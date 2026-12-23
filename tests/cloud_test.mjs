/*
 * SPDX-License-Identifier: MPL-2.0
 * SPDX-FileCopyrightText: Copyright 2026 Siemens
 *
 * Checks the support of accounts of different Entra ID clouds.
 * Run with: node tests/cloud_test.mjs
 */

import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const stored = {};
const storage = {
    async get(key) {
        return { [key]: stored[key] };
    },
    async set(obj) {
        Object.assign(stored, obj);
    },
};
const on_headers = [];
const granted = ["https://login.microsoftonline.com/*"];
globalThis.chrome = {
    storage: { local: storage, session: storage },
    webRequest: {
        onBeforeSendHeaders: {
            addListener: (fn, filter) => on_headers.push({ fn, filter }),
        },
    },
    tabs: {},
    windows: {},
    permissions: {
        async getAll() {
            return { origins: granted };
        },
        async contains({ origins }) {
            return origins.every((o) => granted.includes(o));
        },
    },
};

// platform-firefox.js imports its siblings from src/, as in the packaged extension
const root = path.join(import.meta.dirname, "..");
const dir = await mkdtemp(path.join(os.tmpdir(), "entra-sso-test-"));
await cp(path.join(root, "src"), dir, { recursive: true });
await cp(path.join(root, "platform/firefox/js"), dir, { recursive: true });
const load = (name) => import(pathToFileURL(path.join(dir, name)).href);
const { discover_cloud } = await load("cloud.js");
const { AccountManager, Account } = await load("account.js");
const { PlatformFirefox } = await load("platform-firefox.js");
await rm(dir, { recursive: true, force: true });

let failures = 0;
function check(what, got, want) {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) failures++;
    console.log(ok ? "ok  " : "FAIL", what, "=", JSON.stringify(got));
}

const PUBLIC = "https://login.microsoftonline.com";
const US = "https://login.microsoftonline.us";
const US_GRAPH = "https://graph.microsoft.us";

/* OpenID configuration served by the global endpoint, per tenant */
const configs = {
    public: [PUBLIC, "graph.microsoft.com"],
    us: [US, "graph.microsoft.us"],
    dod: [US, "dod-graph.microsoft.us"],
    "bad-sso": ["https://login.example.com", "graph.microsoft.com"],
    "bad-graph": [US, "graph.example.com"],
};
let fetched = [];
async function fetcher(url, options) {
    fetched.push(url);
    if (options?.credentials !== "omit") throw new Error("sends credentials");
    const tenant = new URL(url).pathname.split("/")[1];
    if (!configs[tenant]) return { ok: false, status: 400 };
    const [origin, msgraph_host] = configs[tenant];
    return {
        ok: true,
        json: async () => ({
            authorization_endpoint: `${origin}/${tenant}/oauth2/authorize`,
            msgraph_host,
        }),
    };
}

/* 1. discovery */
for (const [tenant, want] of [
    ["public", [PUBLIC, "https://graph.microsoft.com"]],
    ["us", [US, US_GRAPH]],
    ["dod", [US, "https://dod-graph.microsoft.us"]],
    ["bad-sso", null],
    ["bad-graph", null],
    ["unknown", null],
    [undefined, null],
]) {
    const got = await discover_cloud(tenant, fetcher).then(
        (c) => [c.sso_url, c.graph_url],
        () => null,
    );
    check("discover " + tenant, got, want);
}

/* 2. accounts resolve and cache their cloud */
const clouds = (am) => am.getRegistered().map((a) => a.ssoUrl());
const broker = (...realms) => ({
    async getAccounts() {
        return realms.map((realm) => new Account({ username: realm, realm }));
    },
});
let am = new AccountManager({ isEnabled: () => false });
await am.loadAccounts(broker("public", "us", "unknown"));
const failed = await am.resolveSsoUrls(fetcher);
check("resolved", clouds(am), [PUBLIC, US, null]);
check(
    "failed reported",
    failed.map((a) => a.username()),
    ["unknown"],
);
fetched = [];
await am.resolveSsoUrls(fetcher);
check("retry only unresolved", fetched.length, 1);

await am.persist();
am = new AccountManager({ isEnabled: () => false });
await am.restore();
check("restored", clouds(am), [PUBLIC, US, null]);

/* a cached cloud is dropped if the account moved to another tenant */
await am.loadAccounts({
    async getAccounts() {
        return [new Account({ username: "us", realm: "public" })];
    },
});
check("moved tenant: rediscovered", am.hasUnresolvedSsoUrls(), true);

/* 3. Graph API of the account's cloud */
const scopes = [];
const graph = [];
const real_fetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
    if (url.includes("/.well-known/")) return fetcher(url, options);
    graph.push(url);
    return { ok: false, status: 404 };
};
am = new AccountManager({ isEnabled: () => true });
await am.loadAccounts({
    ...broker("us", "unknown"),
    async acquireTokenSilently(_account, s) {
        scopes.push(s);
        return { accessToken: "t", expiresOn: Date.now() + 3600 * 1000 };
    },
});
globalThis.fetch = real_fetch;
check("Graph token scope", scopes, [[US_GRAPH + "/.default"]]);
check("Graph request", graph, [US_GRAPH + "/v1.0/me/photos/48x48/$value"]);

/* 4. Firefox injects only into requests to the account's cloud */
const platform = new PlatformFirefox();
check("firefox listens on all clouds", on_headers[0].filter.urls, [
    PUBLIC + "/*",
    US + "/*",
]);
const account = new Account({ username: "a@x" });
platform.update_request_handlers(
    true,
    null,
    {
        acquirePrtSsoCookie: async () => ({
            cookieName: "c",
            cookieContent: "t",
        }),
    },
    () => ({ active: true, account }),
);
const SIGNIN = "/common/oauth2/v2.0/authorize";
for (const [cloud, origin, want] of [
    [PUBLIC, PUBLIC, true],
    [PUBLIC, US, false],
    [US, US, true],
    [US, PUBLIC, false],
    [null, PUBLIC, false],
]) {
    account.sso_url = cloud;
    const { requestHeaders } = await on_headers[0].fn({
        url: origin + SIGNIN,
        requestHeaders: [],
    });
    check(`inject ${cloud} -> ${origin}`, requestHeaders.length > 0, want);
}

/* 5. host permission of the US Government cloud is optional */
await platform.update_host_permissions();
check("US not permitted", platform.is_sso_url_permitted(US), false);
granted.push(US + "/*");
await platform.update_host_permissions();
check("US permitted", platform.is_sso_url_permitted(US), true);

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
