/*
 * SPDX-License-Identifier: MPL-2.0
 * SPDX-FileCopyrightText: Copyright 2026 austride
 *
 * Checks that each account's cloud (authorization and Graph API endpoints)
 * is discovered and cached, that tokens are only injected into requests to
 * its authorization endpoint, and that the Graph API of its cloud is used.
 * Run with: node tests/cloud_test.mjs
 */

import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const store = { local: {}, session: {} };
function area(name) {
    return {
        async get(key) {
            return key in store[name] ? { [key]: store[name][key] } : {};
        },
        async set(obj) {
            Object.assign(store[name], obj);
        },
    };
}
const on_headers = [];
globalThis.chrome = {
    storage: { local: area("local"), session: area("session") },
    webRequest: {
        onBeforeSendHeaders: {
            addListener: (fn, filter) => on_headers.push({ fn, filter }),
        },
    },
    tabs: {},
    windows: {},
    permissions: {
        granted: ["https://login.microsoftonline.com/*"],
        async getAll() {
            return { origins: this.granted };
        },
        async contains({ origins }) {
            return origins.every((o) => this.granted.includes(o));
        },
    },
};

// platform-firefox.js imports its siblings from src/, as in the packaged extension
const root = path.join(import.meta.dirname, "..");
const dir = await mkdtemp(path.join(os.tmpdir(), "entra-sso-test-"));
await cp(path.join(root, "src"), dir, { recursive: true });
await cp(path.join(root, "platform/firefox/js"), dir, { recursive: true });
const load = (name) => import(pathToFileURL(path.join(dir, name)).href);
const { discover_cloud, PUBLIC_SSO_URL } = await load("cloud.js");
const { AccountManager, Account } = await load("account.js");
const { PlatformFirefox } = await load("platform-firefox.js");
await rm(dir, { recursive: true, force: true });

let failures = 0;
function check(what, got, want) {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) failures++;
    console.log(ok ? "ok  " : "FAIL", what, "=", JSON.stringify(got));
}

const US = "https://login.microsoftonline.us";
const PUBLIC_GRAPH = "https://graph.microsoft.com";
const US_GRAPH = "https://graph.microsoft.us";
const DOD_GRAPH = "https://dod-graph.microsoft.us";
const PUBLIC_TENANT = "11111111-1111-1111-1111-111111111111";
const US_TENANT = "22222222-2222-2222-2222-222222222222";
const DOD_TENANT = "44444444-4444-4444-4444-444444444444";
const PUBLIC_CLOUD = { sso_url: PUBLIC_SSO_URL, graph_url: PUBLIC_GRAPH };
const US_CLOUD = { sso_url: US, graph_url: US_GRAPH };

/* OpenID configuration as served by the global endpoint, per tenant */
const configs = {
    [PUBLIC_TENANT]: [PUBLIC_SSO_URL, "graph.microsoft.com"],
    [US_TENANT]: [US, "graph.microsoft.us"],
    [DOD_TENANT]: [US, "dod-graph.microsoft.us"],
    "33333333-3333-3333-3333-333333333333": [
        "https://login.example.com",
        "graph.microsoft.com",
    ],
    "55555555-5555-5555-5555-555555555555": [US, "graph.example.com"],
};
let fetched = [];
async function fetcher(url, options) {
    fetched.push({ url, credentials: options?.credentials });
    const tenant = new URL(url).pathname.split("/")[1];
    if (!configs[tenant]) return { ok: false, status: 400 };
    const [origin, msgraph_host] = configs[tenant];
    return {
        ok: true,
        status: 200,
        async json() {
            return {
                authorization_endpoint: `${origin}/${tenant}/oauth2/authorize`,
                msgraph_host,
            };
        },
    };
}

/* 1. discovery */
check(
    "discover public cloud",
    await discover_cloud(PUBLIC_TENANT, fetcher),
    PUBLIC_CLOUD,
);
check(
    "discover US gov cloud",
    await discover_cloud(US_TENANT, fetcher),
    US_CLOUD,
);
check("discovery asks the global endpoint without credentials", fetched[1], {
    url: `${PUBLIC_SSO_URL}/${US_TENANT}/.well-known/openid-configuration`,
    credentials: "omit",
});
const rejects = async (fn) => {
    try {
        await fn();
        return false;
    } catch {
        return true;
    }
};
check("discover US gov DoD cloud", await discover_cloud(DOD_TENANT, fetcher), {
    sso_url: US,
    graph_url: DOD_GRAPH,
});
check(
    "unsupported endpoint rejected",
    await rejects(() =>
        discover_cloud("33333333-3333-3333-3333-333333333333", fetcher),
    ),
    true,
);
check(
    "unsupported Graph API endpoint rejected",
    await rejects(() =>
        discover_cloud("55555555-5555-5555-5555-555555555555", fetcher),
    ),
    true,
);
check(
    "unknown tenant rejected",
    await rejects(() => discover_cloud("unknown", fetcher)),
    true,
);
check(
    "missing tenant rejected",
    await rejects(() => discover_cloud(undefined, fetcher)),
    true,
);

/* 2. accounts resolve and cache their cloud */
const brokerAccounts = () => [
    new Account({ name: "P", username: "p@x", realm: PUBLIC_TENANT }),
    new Account({ name: "U", username: "u@x", realm: US_TENANT }),
    new Account({ name: "F", username: "f@x", realm: "unknown" }),
];
const token_scopes = [];
const broker = {
    async getAccounts() {
        return brokerAccounts();
    },
    async acquireTokenSilently(_account, scopes) {
        token_scopes.push(scopes);
        throw new Error("no token in tests");
    },
};
let am = new AccountManager({ isEnabled: () => false });
await am.loadAccounts(broker);
check("unresolved before discovery", am.hasUnresolvedSsoUrls(), true);
fetched = [];
const failed = await am.resolveSsoUrls(fetcher);
check(
    "failed accounts reported",
    failed.map((a) => a.username()),
    ["f@x"],
);
check(
    "clouds resolved",
    am.getRegistered().map((a) => [a.ssoUrl(), a.graphUrl()]),
    [
        [PUBLIC_SSO_URL, PUBLIC_GRAPH],
        [US, US_GRAPH],
        [null, null],
    ],
);
fetched = [];
await am.resolveSsoUrls(fetcher);
check(
    "retry only asks for unresolved accounts",
    fetched.map((f) => f.url.split("/")[3]),
    ["unknown"],
);

/* the cloud is stored with the account data and survives a restart */
am.selectAccount("u@x");
await am.persist();
store.session = {};
am = new AccountManager({ isEnabled: () => false });
await am.restore();
check(
    "restored from disk with cloud",
    am.getRegistered().map((a) => [a.ssoUrl(), a.graphUrl()]),
    [
        [PUBLIC_SSO_URL, PUBLIC_GRAPH],
        [US, US_GRAPH],
        [null, null],
    ],
);
await am.loadAccounts(broker);
check(
    "broker data keeps cached cloud",
    am.getRegistered().map((a) => [a.ssoUrl(), a.graphUrl()]),
    [
        [PUBLIC_SSO_URL, PUBLIC_GRAPH],
        [US, US_GRAPH],
        [null, null],
    ],
);

/* a cached cloud is not reused if the account moved to another tenant */
store.session = {};
am = new AccountManager({ isEnabled: () => false });
await am.restore();
const movedBroker = {
    ...broker,
    async getAccounts() {
        return [
            new Account({ name: "U", username: "u@x", realm: PUBLIC_TENANT }),
        ];
    },
};
await am.loadAccounts(movedBroker);
check("other tenant: cloud rediscovered", am.hasUnresolvedSsoUrls(), true);

/* accounts cached without a Graph API endpoint rediscover their cloud */
am = new AccountManager({ isEnabled: () => false });
await am.loadAccounts({
    ...broker,
    async getAccounts() {
        const a = new Account({ name: "U", username: "u@x", realm: US_TENANT });
        a.sso_url = US;
        return [a];
    },
});
check("no Graph API endpoint: unresolved", am.hasUnresolvedSsoUrls(), true);

/* Graph API tokens and requests use the Graph API of the account's cloud */
const graph_fetches = [];
const real_fetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
    if (url.includes("/.well-known/")) return fetcher(url, options);
    graph_fetches.push(url);
    return { ok: false, status: 404 };
};
am = new AccountManager({ isEnabled: () => true });
token_scopes.length = 0;
await am.loadAccounts({
    ...broker,
    async getAccounts() {
        return [
            new Account({ name: "U", username: "u@x", realm: US_TENANT }),
            new Account({ name: "F", username: "f@x", realm: "unknown" }),
        ];
    },
    async acquireTokenSilently(_account, scopes) {
        token_scopes.push(scopes);
        return { accessToken: "t", expiresOn: Date.now() + 3600 * 1000 };
    },
});
check("Graph token scope of the account's cloud", token_scopes, [
    [US_GRAPH + "/.default"],
]);
check("Graph request to the account's cloud", graph_fetches, [
    US_GRAPH + "/v1.0/me/photos/48x48/$value",
]);
globalThis.fetch = real_fetch;

/* 3. Firefox injects only into requests to the account's cloud */
const platform = new PlatformFirefox();
check("firefox listens on all supported endpoints", on_headers[0].filter.urls, [
    PUBLIC_SSO_URL + "/*",
    US + "/*",
]);
const acquired = [];
const prtBroker = {
    async acquirePrtSsoCookie(account, url) {
        acquired.push(url);
        return {
            cookieName: "x-ms-RefreshTokenCredential",
            cookieContent: "t",
        };
    },
};
const make_account = (sso_url) => {
    const a = new Account({ username: "a@x" });
    a.sso_url = sso_url;
    return a;
};
let injected_account = null;
platform.update_request_handlers(true, null, prtBroker, () => ({
    active: true,
    account: injected_account,
}));
async function inject(url) {
    const { requestHeaders } = await on_headers[0].fn({
        url,
        requestHeaders: [],
    });
    return requestHeaders.length > 0;
}
const SIGNIN = "/common/oauth2/v2.0/authorize?client_id=c";
injected_account = make_account(PUBLIC_SSO_URL);
check(
    "public account: public cloud request",
    await inject(PUBLIC_SSO_URL + SIGNIN),
    true,
);
check("public account: US gov request", await inject(US + SIGNIN), false);
injected_account = make_account(US);
check("US gov account: US gov request", await inject(US + SIGNIN), true);
check(
    "US gov account: public cloud request",
    await inject(PUBLIC_SSO_URL + SIGNIN),
    false,
);
injected_account = make_account(null);
check(
    "unknown cloud: no injection",
    [await inject(PUBLIC_SSO_URL + SIGNIN), await inject(US + SIGNIN)],
    [false, false],
);
check("tokens acquired for the request URLs", acquired, [
    PUBLIC_SSO_URL + SIGNIN,
    US + SIGNIN,
]);

/* 4. host permission is checked for the account's cloud */
await platform.update_host_permissions();
check(
    "permitted: public cloud",
    platform.is_sso_url_permitted(PUBLIC_SSO_URL),
    true,
);
check("not permitted: US gov", platform.is_sso_url_permitted(US), false);
check(
    "US gov account needs permission",
    platform.is_sso_url_permitted(platform.getSsoUrl(make_account(US))),
    false,
);
chrome.permissions.granted.push(US + "/*");
await platform.update_host_permissions();
check("granted: US gov", platform.is_sso_url_permitted(US), true);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
