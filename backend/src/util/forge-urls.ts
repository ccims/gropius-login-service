/**
 * Helpers for the URLs of the git forges (GitHub / GitHub Enterprise Server, GitLab, Gitea / Forgejo)
 * that the sync-capable strategies talk to.
 *
 * Conventions (shared with the sync, see `ImsTypeDescriptor` in gropius-backend/sync-core):
 * - An IMS of type `<type>` has the templated field `<type>-url` (web base URL, no trailing slash)
 *   and optionally `<type>-api-url` (API base URL, no trailing slash).
 */

export type ForgeType = "github" | "gitlab" | "gitea";

/**
 * Trims whitespace and trailing slashes of a URL.
 * Validates that the result is an absolute http(s) URL.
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
        throw new Error(`${name} is not a valid URL: ${url}`);
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`${name} must be a http(s) URL: ${url}`);
    }
    return trimmed;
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
 * Default REST API base URL for a forge web base URL.
 * - GitHub: `https://api.github.com` for github.com, `<base>/api/v3` for GitHub Enterprise Server
 * - GitLab: `<base>/api/v4`
 * - Gitea / Forgejo: `<base>/api/v1`
 */
export function defaultApiUrl(type: ForgeType, baseUrl: string): string {
    switch (type) {
        case "github":
            return isGithubDotCom(baseUrl) ? "https://api.github.com" : `${baseUrl}/api/v3`;
        case "gitlab":
            return `${baseUrl}/api/v4`;
        case "gitea":
            return `${baseUrl}/api/v1`;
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
 * Normalizes the forge URL entries (`<type>-url`, `<type>-api-url` for github/gitlab/gitea) of an
 * `imsTemplatedFieldsFilter` by removing trailing slashes, as the sync stores these IMS templated fields
 * without trailing slash and the matching is an exact comparison.
 * Legacy keys (e.g. `graphql-url`, `root-url`) are left untouched to not break existing matches.
 *
 * @param filter The filter to normalize. Is not modified.
 * @returns A normalized copy
 */
export function normalizeImsFilterUrls(filter: object): object {
    const result = {};
    for (const [key, value] of Object.entries(filter)) {
        if (/^(github|gitlab|gitea)(-api)?-url$/.test(key) && typeof value === "string") {
            result[key] = value.trim().replace(/\/+$/, "");
        } else {
            result[key] = value;
        }
    }
    return result;
}
