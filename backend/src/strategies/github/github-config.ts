import type { Schema } from "jtd";
import {
    defaultApiUrl,
    githubUrlsFromGraphqlUrl,
    isGithubDotCom,
    normalizeBaseUrl,
    normalizeImsFilterUrls,
} from "../../util/forge-urls.js";

/**
 * JTD schema of the `imsTemplatedFieldsFilter` of the GitHub strategies.
 * `github-url` (and optionally `github-api-url`) are the fields of the IMS template used by the reworked sync,
 * `graphql-url` is the field of the legacy "Github" IMS template (kept for existing instances).
 */
export const githubImsFilterSchema: Schema = {
    optionalProperties: {
        "github-url": { type: "string" },
        "github-api-url": { type: "string" },
        "graphql-url": { type: "string" },
    },
    additionalProperties: true,
    nullable: true,
};

export interface ResolvedGithubUrls {
    /** Web base URL, e.g. `https://github.com` or `https://ghes.example.org` */
    baseUrl: string;
    /** REST API base URL, e.g. `https://api.github.com` or `https://ghes.example.org/api/v3` */
    apiUrl: string;
}

/**
 * Validates the GitHub related parts of an instance config (shared by `github` and `github-token`)
 * and fills in the default `imsTemplatedFieldsFilter` (`{"github-url": <baseUrl>}`).
 *
 * Accepted config:
 * - `baseUrl`: web base URL of github.com or a GitHub Enterprise Server. Optional.
 * - `apiUrl`: REST API base URL. Optional, derived from `baseUrl`.
 * - `imsTemplatedFieldsFilter`: Optional. Must contain `github-url` or the legacy `graphql-url`.
 *
 * @param instanceConfig The config to check. Modified in place.
 * @returns The modified config
 */
export function checkAndExtendGithubConfig(instanceConfig: object): object {
    if (instanceConfig["baseUrl"] != null) {
        instanceConfig["baseUrl"] = normalizeBaseUrl(instanceConfig["baseUrl"], "baseUrl");
    }
    if (instanceConfig["apiUrl"] != null) {
        instanceConfig["apiUrl"] = normalizeBaseUrl(instanceConfig["apiUrl"], "apiUrl");
    }
    const filter = instanceConfig["imsTemplatedFieldsFilter"];
    if (filter) {
        if (typeof filter !== "object" || Array.isArray(filter)) {
            throw new Error("imsTemplatedFieldsFilter must be an object");
        }
        if (!filter["github-url"] && !filter["graphql-url"]) {
            throw new Error(
                "imsTemplatedFieldsFilter must contain `github-url` (or the legacy `graphql-url`) of the GitHub instance",
            );
        }
        instanceConfig["imsTemplatedFieldsFilter"] = normalizeImsFilterUrls(filter);
    } else {
        instanceConfig["imsTemplatedFieldsFilter"] = {
            "github-url": instanceConfig["baseUrl"] ?? "https://github.com",
        };
    }
    return instanceConfig;
}

/**
 * Resolves the web and API URLs of the GitHub instance an instance config refers to.
 * Works for configs created before GitHub Enterprise support was extended (legacy `graphql-url` filter,
 * no `baseUrl`/`apiUrl`).
 *
 * Precedence: explicit `baseUrl`/`apiUrl` > filter `github-url`/`github-api-url` > legacy filter `graphql-url`
 * > github.com.
 *
 * @param instanceConfig The instance config
 * @returns The resolved URLs
 */
export function resolveGithubUrls(instanceConfig: object): ResolvedGithubUrls {
    const filter = instanceConfig["imsTemplatedFieldsFilter"] ?? {};
    const fromGraphql = githubUrlsFromGraphqlUrl(filter["graphql-url"]);
    const baseUrl = normalizeBaseUrl(
        instanceConfig["baseUrl"] ?? filter["github-url"] ?? fromGraphql?.baseUrl ?? "https://github.com",
        "baseUrl",
    );
    const explicitApiUrl = instanceConfig["apiUrl"] ?? filter["github-api-url"];
    let apiUrl: string;
    if (explicitApiUrl) {
        apiUrl = normalizeBaseUrl(explicitApiUrl, "apiUrl");
    } else if (!instanceConfig["baseUrl"] && !filter["github-url"] && fromGraphql) {
        apiUrl = fromGraphql.apiUrl;
    } else {
        apiUrl = defaultApiUrl("github", baseUrl);
    }
    return { baseUrl: isGithubDotCom(baseUrl) ? "https://github.com" : baseUrl, apiUrl };
}

/**
 * The URL constraints an IMS must fulfil to match a GitHub strategy instance (in addition to the IMS filter):
 * its `github-api-url`, if set, must be the API URL the instance uses.
 *
 * @param instanceConfig The instance config
 * @returns Map of IMS templated field to the required URL
 */
export function githubImsUrlConstraints(instanceConfig: object): Record<string, string> {
    return { "github-api-url": resolveGithubUrls(instanceConfig).apiUrl };
}

/**
 * Converts a github id from an IMSUser templated field to the JSON number stored in login data
 * (the `jsonb @>` match is type sensitive).
 *
 * @param value The value of the `github_id` templated field
 * @returns The id as number, or undefined if not a valid id
 */
export function toGithubId(value: unknown): number | undefined {
    if (typeof value === "number" && Number.isInteger(value) && value > 0) {
        return value;
    }
    if (typeof value === "string" && /^[0-9]+$/.test(value.trim())) {
        const parsed = parseInt(value.trim(), 10);
        return parsed > 0 ? parsed : undefined;
    }
    return undefined;
}
