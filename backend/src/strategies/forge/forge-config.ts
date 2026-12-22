import type { Schema } from "jtd";
import { defaultApiUrl, type ForgeType, normalizeBaseUrl, normalizeImsFilterUrls } from "../../util/forge-urls.js";
import { readTokenOwner } from "../token-check.js";

/**
 * User data of a GitLab / Gitea account, as returned by `<api>/user`
 */
export interface ForgeUser {
    /** Numeric user id, as string (matches the `<type>_id` IMSUser templated field, which is a JSON string) */
    id: string;
    username: string;
    displayName: string;
    email?: string;
}

/**
 * Describes a git forge type (GitLab, Gitea) for the generic OAuth and token strategies
 */
export interface ForgeDescriptor {
    /** IMS type, prefix of the IMS templated fields `<type>-url` and `<type>-api-url` */
    type: "gitlab" | "gitea";
    /** Human readable name, used in error messages */
    displayName: string;
    /** Product name, used in error messages about accounts */
    productName: string;
    /** Name of the IMSUser templated field (and login data key) holding the user id (as JSON string) */
    idField: "gitlab_id" | "gitea_id";
    /** Default web base URL if neither `baseUrl` nor the IMS filter gives one; null: must be configured */
    defaultBaseUrl: string | null;
    /** OAuth authorization endpoint, relative to the web base URL */
    authorizePath: string;
    /** OAuth token endpoint, relative to the web base URL */
    tokenPath: string;
    /** Default scopes for login / registration */
    defaultLoginScopes: string[];
    /**
     * Default scopes for login / registration if sync is disabled for the strategy instance.
     * Default: {@link defaultLoginScopes}
     */
    defaultLoginScopesWithoutSync?: string[];
    /** Default scopes when registering for sync */
    defaultSyncScopes: string[];
    /** Whether to send `redirect_uri` with refresh token requests */
    sendRedirectUriOnRefresh: boolean;
    /** OAuth error codes (besides `invalid_grant`) of a refresh request that mean the refresh token is unusable */
    additionalPermanentRefreshErrors: string[];
    /** Request headers that authenticate with a personal access token */
    patHeaders: (token: string) => Record<string, string>;
    /** Maps the JSON of `<api>/user` to the user data; null if the response is unusable */
    parseUser: (json: any) => ForgeUser | null;
}

/**
 * The part of a {@link ForgeDescriptor} needed for the URLs of an instance config and the IMS filter
 * (also used by the Jira strategies)
 */
export type ForgeUrlDescriptor = Pick<ForgeDescriptor, "displayName" | "defaultBaseUrl"> & { type: ForgeType };

/**
 * Converts a forge user id from an IMSUser templated field or API response to the JSON string
 * that is stored in login data and IMSUser templated fields (`jsonb @>` matching is type sensitive).
 *
 * @param value The id (number or numeric string)
 * @returns The id as string, or undefined if it is not a valid id
 */
export function toForgeId(value: unknown): string | undefined {
    if (typeof value === "number" && Number.isInteger(value) && value > 0) {
        return value.toString();
    }
    if (typeof value === "string" && /^[0-9]+$/.test(value.trim()) && parseInt(value.trim(), 10) > 0) {
        return value.trim();
    }
    return undefined;
}

/**
 * JTD schema for the `imsTemplatedFieldsFilter` of a forge strategy
 */
export function forgeImsFilterSchema(descriptor: ForgeUrlDescriptor): Schema {
    return {
        optionalProperties: {
            [`${descriptor.type}-url`]: { type: "string" },
            [`${descriptor.type}-api-url`]: { type: "string" },
        },
        additionalProperties: true,
        nullable: true,
    };
}

/**
 * Validates and extends the forge related parts of an instance config (shared by OAuth and token strategies).
 *
 * - `baseUrl`: web base URL. Default: the `<type>-url` of the filter, else the forge default (gitlab.com).
 * - `apiUrl`: API base URL. Optional, derived at runtime (`<type>-api-url` of the filter, else
 *   `<base>/api/v4` resp. `<base>/api/v1`).
 * - `imsTemplatedFieldsFilter`: Default `{"<type>-url": baseUrl}`; URL values are stored without trailing slash.
 *
 * @param descriptor The forge type
 * @param instanceConfig The instance config. Modified in place.
 * @returns The modified config
 */
export function checkAndExtendForgeConfig(descriptor: ForgeUrlDescriptor, instanceConfig: object): object {
    const urlField = `${descriptor.type}-url`;
    let filter = instanceConfig["imsTemplatedFieldsFilter"];
    if (filter !== undefined && filter !== null) {
        if (typeof filter !== "object" || Array.isArray(filter)) {
            throw new Error("imsTemplatedFieldsFilter must be an object");
        }
        filter = normalizeImsFilterUrls(filter);
        if (Object.keys(filter).length == 0) {
            throw new Error("imsTemplatedFieldsFilter must not be empty");
        }
        for (const key of [urlField, `${descriptor.type}-api-url`]) {
            if (filter[key] != null) {
                normalizeBaseUrl(filter[key], `${key} of imsTemplatedFieldsFilter`);
            }
        }
    }
    const baseUrl = instanceConfig["baseUrl"] ?? filter?.[urlField] ?? descriptor.defaultBaseUrl;
    if (!baseUrl) {
        throw new Error(
            `baseUrl (or ${urlField} in imsTemplatedFieldsFilter) of the ${descriptor.displayName} is required`,
        );
    }
    instanceConfig["baseUrl"] = normalizeBaseUrl(baseUrl, "baseUrl");
    if (instanceConfig["apiUrl"] != null) {
        instanceConfig["apiUrl"] = normalizeBaseUrl(instanceConfig["apiUrl"], "apiUrl");
    }
    instanceConfig["imsTemplatedFieldsFilter"] = filter ?? { [urlField]: instanceConfig["baseUrl"] };
    return instanceConfig;
}

/**
 * Resolves the web base URL and API URL of a (checked) forge instance config.
 *
 * @param descriptor The forge type
 * @param instanceConfig The instance config
 * @returns The URLs
 */
export function resolveForgeUrls(
    descriptor: ForgeUrlDescriptor,
    instanceConfig: object,
): { baseUrl: string; apiUrl: string } {
    const filter = instanceConfig["imsTemplatedFieldsFilter"] ?? {};
    const baseUrl = normalizeBaseUrl(
        instanceConfig["baseUrl"] ?? filter[`${descriptor.type}-url`] ?? descriptor.defaultBaseUrl,
        "baseUrl",
    );
    const explicitApiUrl = instanceConfig["apiUrl"] ?? filter[`${descriptor.type}-api-url`];
    const apiUrl = explicitApiUrl
        ? normalizeBaseUrl(explicitApiUrl, "apiUrl")
        : defaultApiUrl(descriptor.type, baseUrl);
    return { baseUrl, apiUrl };
}

/**
 * The URL constraints an IMS must fulfil to match a forge strategy instance (in addition to the IMS filter):
 * its `<type>-api-url`, if set, must be the API URL the instance uses.
 *
 * @param descriptor The forge type
 * @param instanceConfig The instance config
 * @returns Map of IMS templated field to the required URL
 */
export function forgeImsUrlConstraints(descriptor: ForgeUrlDescriptor, instanceConfig: object): Record<string, string> {
    return { [`${descriptor.type}-api-url`]: resolveForgeUrls(descriptor, instanceConfig).apiUrl };
}

/**
 * Fetches the user owning the given token, usually from `<api>/user`.
 *
 * @param descriptor The forge type
 * @param userUrl The URL of the current user endpoint (`<api>/user`)
 * @param authHeaders The headers that authenticate the request (e.g. `Authorization`)
 * @param options `rejectRedirects`: fail instead of following redirects (for credentials in custom headers, which
 *     fetch would forward to another host); `timeoutMs`: request timeout, default 30 s
 * @returns The user, or null if the token is invalid or the response unusable
 * @throws If the instance cannot be reached, redirects (with `rejectRedirects`) or the answer says nothing about
 *     the token
 */
export async function fetchForgeUser(
    descriptor: ForgeDescriptor,
    userUrl: string,
    authHeaders: Record<string, string>,
    options: { rejectRedirects?: boolean; timeoutMs?: number } = {},
): Promise<ForgeUser | null> {
    const response = await fetch(userUrl, {
        method: "GET",
        headers: {
            ...authHeaders,
            Accept: "application/json",
            "User-Agent": "gropius-login-service",
        },
        redirect: options.rejectRedirects ? "error" : "follow",
        signal: AbortSignal.timeout(options.timeoutMs ?? 30 * 1000),
    });
    const user = await readTokenOwner(response);
    return user && descriptor.parseUser(user);
}

/**
 * GitLab (gitlab.com and self-managed).
 *
 * - OAuth: `/oauth/authorize`, `/oauth/token`; access tokens expire after 2h, refresh tokens rotate
 *   (https://docs.gitlab.com/api/oauth2/).
 * - User: `GET /api/v4/user` -> `{id, username, name, email, bot, ...}`.
 * - Scopes: `read_user` (login), `api` (sync; complete read/write API access).
 */
export const GITLAB_DESCRIPTOR: ForgeDescriptor = {
    type: "gitlab",
    displayName: "GitLab instance",
    productName: "GitLab",
    idField: "gitlab_id",
    defaultBaseUrl: "https://gitlab.com",
    authorizePath: "/oauth/authorize",
    tokenPath: "/oauth/token",
    defaultLoginScopes: ["read_user"],
    defaultSyncScopes: ["api"],
    sendRedirectUriOnRefresh: true,
    additionalPermanentRefreshErrors: [],
    // PATs, project and group access tokens; the header is not forwarded on redirects, so they are rejected
    patHeaders: (token) => ({ "PRIVATE-TOKEN": token }),
    parseUser: (json) => {
        // GitLab returns the id as JSON number; anything else is not a usable identity
        if (typeof json?.id !== "number" || !Number.isSafeInteger(json.id) || json.id <= 0) {
            return null;
        }
        const id = toForgeId(json.id);
        if (!id || typeof json.username !== "string") {
            return null;
        }
        return {
            id,
            username: json.username,
            displayName: json.name || json.username,
            email: json.email || json.public_email || undefined,
        };
    },
};

/**
 * Gitea and Forgejo.
 *
 * - OAuth: `/login/oauth/authorize`, `/login/oauth/access_token`; access tokens expire (default 1h),
 *   refresh tokens are returned on refresh (the old one stays valid unless `INVALIDATE_REFRESH_TOKENS`)
 *   (https://docs.gitea.com/development/oauth2-provider).
 * - User: `GET /api/v1/user` -> `{id, login, full_name, email, ...}`.
 * - Scopes: granular scopes since Gitea 1.23 (older versions and unknown scopes: full access).
 *   Gitea remembers the granted scopes per application, so login and sync use the same scopes by default.
 */
export const GITEA_DESCRIPTOR: ForgeDescriptor = {
    type: "gitea",
    displayName: "Gitea/Forgejo instance",
    productName: "Gitea/Forgejo",
    idField: "gitea_id",
    defaultBaseUrl: null,
    authorizePath: "/login/oauth/authorize",
    tokenPath: "/login/oauth/access_token",
    defaultLoginScopes: ["read:user", "read:repository", "write:issue"],
    // Without sync, the token is only used to read the profile. If sync is enabled later, users have to
    // re-authorize the application once (Gitea remembers the granted scopes).
    defaultLoginScopesWithoutSync: ["read:user"],
    defaultSyncScopes: ["read:user", "read:repository", "write:issue"],
    sendRedirectUriOnRefresh: false,
    // Gitea answers `unauthorized_client` if a refresh token is used twice (with INVALIDATE_REFRESH_TOKENS)
    // and revokes the whole grant
    additionalPermanentRefreshErrors: ["unauthorized_client"],
    patHeaders: (token) => ({ Authorization: `token ${token}` }),
    parseUser: (json) => {
        const id = toForgeId(json?.id);
        if (!id || typeof json.login !== "string") {
            return null;
        }
        return {
            id,
            username: json.login,
            displayName: json.full_name || json.login,
            email: json.email || undefined,
        };
    },
};
