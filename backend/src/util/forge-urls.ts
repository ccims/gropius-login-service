/**
 * Helpers for the URLs of the IMSs (GitHub / GitHub Enterprise Server, GitLab, Gitea / Forgejo, Jira)
 * that the sync-capable strategies talk to.
 *
 * Conventions (shared with the sync, see `ImsTypeDescriptor` in gropius-backend/sync-core):
 * - An IMS of type `<type>` has the templated field `<type>-url` (web base URL, no trailing slash)
 *   and optionally `<type>-api-url` (API base URL, no trailing slash).
 */

export type ForgeType = "github" | "gitlab" | "gitea" | "jira";

/**
 * Trims whitespace and trailing slashes of a URL.
 * Validates that the result is an absolute http(s) URL.
 * The error messages do not contain the value, as it may contain credentials.
 *
 * @param url The URL to normalize
 * @param name The name of the config value (for error messages)
 * @returns The normalized URL
 */
export function normalizeBaseUrl(url: string, name = "url"): string {
    if (typeof url !== "string" || url.trim().length == 0) {
        throw new Error(`${name} must be a non-empty string`);
    }
    const trimmed = url.trim().replace(/\/+$/, "");
    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error(`${name} is not a valid URL`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`${name} must be a http(s) URL`);
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error(`${name} must not contain credentials, a query or a fragment`);
    }
    return trimmed;
}

/**
 * Validates an optional URL of an instance config that may have any form (e.g. a query)
 *
 * @param url The value; null, undefined and empty are accepted
 * @param name The name of the config value (for the error message, which does not contain the value)
 * @throws Error if the value is not a valid URL
 */
export function checkUrl(url: string | null | undefined, name: string): void {
    if (url && !URL.canParse(url)) {
        throw new Error(`${name} is not a valid URL`);
    }
}

/**
 * Normalizes a URL for comparing two URLs that should point to the same place:
 * scheme and host lower case (done by `URL`), default ports removed, no trailing slash.
 * Values that other URL parsers may read differently (whitespace, backslash) or with a fragment are not accepted.
 *
 * @param url The URL
 * @returns The normalized URL, or null if the value is not an absolute http(s) URL
 */
export function normalizeUrlForComparison(url: unknown): string | null {
    if (typeof url !== "string" || url.trim().length == 0) {
        return null;
    }
    if (/[\s\\#]/.test(url.trim())) {
        return null;
    }
    let parsed: URL;
    try {
        parsed = new URL(url.trim());
    } catch {
        return null;
    }
    // URLs with credentials are never considered equal to anything
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
        return null;
    }
    const path = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.protocol}//${parsed.host}${path}${parsed.search}`;
}

/**
 * Whether an IMS templated field holds the web or API URL of the IMS
 *
 * @param field The name of the templated field, e.g. `jira-url`, `gitlab-api-url` or the legacy `graphql-url`
 */
export function isImsUrlField(field: string): boolean {
    return field === "graphql-url" || /^(github|gitlab|gitea|jira)(-api)?-url$/.test(field);
}

/**
 * Whether two values of a URL field ({@link isImsUrlField}) are the same URL, see {@link normalizeUrlForComparison}.
 * Another host, scheme, port or path is another URL.
 */
export function isSameImsUrl(actual: unknown, expected: unknown): boolean {
    const normalizedActual = normalizeUrlForComparison(actual);
    return normalizedActual != null && normalizedActual === normalizeUrlForComparison(expected);
}

/**
 * Checks the URL fields of an IMS against the URLs a strategy instance resolves to.
 *
 * For every field in `requiredUrls`, the IMS value must be absent (null, undefined or empty string;
 * the sync then derives the URL itself from the fields already matched by the IMS filter)
 * or point to the same URL after {@link normalizeUrlForComparison}.
 *
 * @param imsTemplatedValues The templated field values of the IMS
 * @param requiredUrls Map of IMS templated field name to the URL the instance uses
 * @returns `true` iff no field contradicts the instance
 */
export function imsUrlsMatch(imsTemplatedValues: object, requiredUrls: Record<string, string> | null): boolean {
    if (!requiredUrls) {
        return true;
    }
    for (const [field, expected] of Object.entries(requiredUrls)) {
        const actual = imsTemplatedValues?.[field];
        if (actual === null || actual === undefined || actual === "") {
            continue;
        }
        if (!isSameImsUrl(actual, expected)) {
            return false;
        }
    }
    return true;
}

/**
 * Whether the given base URL is the public github.com (as opposed to a GitHub Enterprise Server)
 */
export function isGithubDotCom(baseUrl: string): boolean {
    try {
        const host = new URL(baseUrl).host.toLowerCase();
        return host == "github.com" || host == "www.github.com" || host == "api.github.com";
    } catch {
        return false;
    }
}

/**
 * Default REST API base URL for a web base URL.
 * - GitHub: `https://api.github.com` for github.com, `<base>/api/v3` for GitHub Enterprise Server
 * - GitLab: `<base>/api/v4`
 * - Gitea / Forgejo: `<base>/api/v1`
 * - Jira: `<base>` (`rest/api/<version>/...` is relative to it, as Jira has several REST APIs and versions)
 */
export function defaultApiUrl(type: ForgeType, baseUrl: string): string {
    switch (type) {
        case "github":
            return isGithubDotCom(baseUrl) ? "https://api.github.com" : `${baseUrl}/api/v3`;
        case "gitlab":
            return `${baseUrl}/api/v4`;
        case "gitea":
            return `${baseUrl}/api/v1`;
        case "jira":
            return baseUrl;
    }
}

/**
 * Derives the GitHub web base URL and REST API URL from a legacy `graphql-url` IMS filter value.
 * - `https://api.github.com/graphql` -> `https://github.com`, `https://api.github.com`
 * - `https://HOST/api/graphql` -> `https://HOST`, `https://HOST/api/v3`
 *
 * @param graphqlUrl The legacy GraphQL URL
 * @returns The derived URLs, or null if the URL has an unknown shape
 */
export function githubUrlsFromGraphqlUrl(graphqlUrl: string): { baseUrl: string; apiUrl: string } | null {
    if (typeof graphqlUrl !== "string") {
        return null;
    }
    const url = graphqlUrl.trim().replace(/\/+$/, "");
    if (isGithubDotCom(url)) {
        return { baseUrl: "https://github.com", apiUrl: "https://api.github.com" };
    }
    if (url.endsWith("/api/graphql")) {
        const baseUrl = url.substring(0, url.length - "/api/graphql".length);
        return { baseUrl, apiUrl: `${baseUrl}/api/v3` };
    }
    return null;
}

/**
 * Normalizes the forge URL entries (`<type>-url`, `<type>-api-url` for github/gitlab/gitea/jira) of an
 * `imsTemplatedFieldsFilter` by removing trailing slashes.
 * Other keys (e.g. the legacy `graphql-url`) are left untouched to not break existing matches.
 *
 * @param filter The filter to normalize. Is not modified.
 * @returns A normalized copy
 */
export function normalizeImsFilterUrls(filter: object): object {
    const result = {};
    for (const [key, value] of Object.entries(filter)) {
        if (isImsUrlField(key) && key !== "graphql-url" && typeof value === "string") {
            result[key] = value.trim().replace(/\/+$/, "");
        } else {
            result[key] = value;
        }
    }
    return result;
}
