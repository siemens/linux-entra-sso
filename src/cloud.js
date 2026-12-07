/*
 * SPDX-License-Identifier: MPL-2.0
 * SPDX-FileCopyrightText: Copyright 2026 austride
 */

/*
 * Entra ID clouds. Each account signs in at the authorization endpoint of
 * its own cloud, which is discovered from the tenant's OpenID configuration.
 * SSO tokens are only injected into requests to that endpoint.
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

/*
 * Discover the authorization endpoint of a tenant. The global endpoint
 * answers for tenants of all clouds and points to the cloud the tenant
 * belongs to.
 *
 * @returns origin of the authorization endpoint, e.g.
 *          https://login.microsoftonline.us
 */
export async function discover_sso_url(tenant, fetcher = fetch) {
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
    const origin = URL.parse(config?.authorization_endpoint)?.origin;
    if (!is_sso_url(origin)) {
        throw new Error("unsupported authorization endpoint: " + origin);
    }
    return origin;
}
