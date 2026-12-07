/*
 * SPDX-License-Identifier: MPL-2.0
 * SPDX-FileCopyrightText: Copyright 2026 austride
 */

/*
 * Entra ID clouds. Each account signs in at the authorization endpoint of
 * its own cloud and queries the Graph API of that cloud. Both are discovered
 * from the tenant's OpenID configuration. SSO tokens are only injected into
 * requests to the account's authorization endpoint.
 */

/* authorization endpoint of the public (global) cloud */
export const PUBLIC_SSO_URL = "https://login.microsoftonline.com";

/*
 * Authorization endpoints we support. All but the public cloud are optional
 * host permissions, which are requested from the user when an account needs
 * them.
 */
export const SSO_URLS = Object.freeze([
    PUBLIC_SSO_URL,
    /* US Government (GCC High, DoD) */
    "https://login.microsoftonline.us",
]);

/* Microsoft Graph endpoints of the supported clouds */
export const GRAPH_URLS = Object.freeze([
    "https://graph.microsoft.com",
    /* US Government L4 (GCC High) */
    "https://graph.microsoft.us",
    /* US Government L5 (DoD) */
    "https://dod-graph.microsoft.us",
]);

export function is_sso_url(origin) {
    return SSO_URLS.includes(origin);
}

/* WebRequest URL patterns matching all supported authorization endpoints */
export function sso_url_patterns() {
    return SSO_URLS.map((url) => url + "/*");
}

/* The authorization endpoint of an account, or null if not known (yet). */
export function sso_url_of(account) {
    return account?.ssoUrl?.() ?? null;
}

/* The Graph API endpoint of an account, or null if not known (yet). */
export function graph_url_of(account) {
    return account?.graphUrl?.() ?? null;
}

/*
 * Discover the cloud of a tenant. The global endpoint answers for tenants
 * of all clouds and points to the cloud the tenant belongs to.
 *
 * @returns origins of the authorization and Graph API endpoints, e.g.
 *          { sso_url: "https://login.microsoftonline.us",
 *            graph_url: "https://graph.microsoft.us" }
 */
export async function discover_cloud(tenant, fetcher = fetch) {
    if (!tenant) throw new Error("account has no tenant");
    const url =
        PUBLIC_SSO_URL +
        "/" +
        encodeURIComponent(tenant) +
        "/.well-known/openid-configuration";
    const response = await fetcher(url, { credentials: "omit" });
    if (!response.ok) {
        throw new Error(
            "OpenID configuration not available (HTTP " + response.status + ")",
        );
    }
    const config = await response.json();
    const sso_url = URL.parse(config?.authorization_endpoint)?.origin;
    if (!is_sso_url(sso_url)) {
        throw new Error("unsupported authorization endpoint: " + sso_url);
    }
    const graph_url = URL.parse("https://" + config?.msgraph_host)?.origin;
    if (!GRAPH_URLS.includes(graph_url)) {
        throw new Error("unsupported Graph API endpoint: " + graph_url);
    }
    return { sso_url, graph_url };
}
