import type { Schema } from "jtd";
import { isSameImsUrl, normalizeUrlForComparison } from "../../util/forge-urls.js";
import { combineURL } from "../../util/utils.js";
import { InstanceConfigError, readTokenOwner } from "../token-check.js";
import {
    checkAndExtendForgeConfig,
    type ForgeUrlDescriptor,
    forgeImsFilterSchema,
    forgeImsUrlConstraints,
    resolveForgeUrls,
} from "../forge/forge-config.js";

/**
 * URL handling of the Jira strategies (`jira`, `jira-token-cloud`, `jira-token-datacenter`).
 * There is one IMS type `jira` for Cloud and Data Center, with the IMS templated fields
 * `jira-url` (web base URL, may have a context path, e.g. `https://jira.example.org/jira`) and `jira-api-url` (optional).
 *
 * The API URL is the URL `rest/api/2/...` is relative to. Default: the web base URL.
 */
const JIRA_URL_DESCRIPTOR: ForgeUrlDescriptor = {
    type: "jira",
    displayName: "Jira site",
    defaultBaseUrl: null,
};

/**
 * JTD schema of the URL related config entries of the Jira strategies
 */
export const jiraUrlConfigSchema: Record<string, Schema> = {
    imsTemplatedFieldsFilter: forgeImsFilterSchema(JIRA_URL_DESCRIPTOR),
    baseUrl: { type: "string", nullable: true },
    apiUrl: { type: "string", nullable: true },
};

/**
 * Validates and extends the URL related parts of an instance config, like the forge strategies do
 * ({@link checkAndExtendForgeConfig}).
 *
 * - `baseUrl`: web base URL of the Jira site. Default: `jira-url` of the filter. One of the two is required.
 * - `apiUrl`: URL the REST API paths (`rest/api/2/...`) are relative to.
 *   Optional, default `jira-api-url` of the filter, else `baseUrl`.
 * - `imsTemplatedFieldsFilter`: always contains `jira-url`, which must be the same URL as `baseUrl`
 *   (without it, the instance would match IMSs of any host).
 *
 * @param instanceConfig The instance config. Modified in place.
 * @returns The modified config
 */
export function checkAndExtendJiraConfig(instanceConfig: object): object {
    checkAndExtendForgeConfig(JIRA_URL_DESCRIPTOR, instanceConfig);
    const baseUrl = instanceConfig["baseUrl"];
    const filter = instanceConfig["imsTemplatedFieldsFilter"];
    filter["jira-url"] ??= baseUrl;
    if (normalizeUrlForComparison(filter["jira-url"]) !== normalizeUrlForComparison(baseUrl)) {
        throw new Error("baseUrl and jira-url of imsTemplatedFieldsFilter must be the same URL");
    }
    return instanceConfig;
}

/**
 * Removes `root-url` from the IMS filter of an instance that was created by an earlier version. No IMS has this field
 * anymore, so the instance would match none.
 *
 * Kept if it seems to be set on purpose (for an own IMS template), i.e. if it is added or changed with this update,
 * or if it is not the URL of the Jira site although the instance already has one.
 *
 * @param instanceConfig The new instance config. Modified in place
 * @param storedConfig The current instance config
 */
export function removeOutdatedRootUrl(instanceConfig: object, storedConfig: object): void {
    const filter = instanceConfig["imsTemplatedFieldsFilter"];
    const storedFilter = storedConfig["imsTemplatedFieldsFilter"];
    const rootUrl = filter?.["root-url"];
    if (rootUrl === undefined || rootUrl !== storedFilter?.["root-url"]) {
        return;
    }
    const isFromEarlierVersion = !storedConfig["baseUrl"] && !storedFilter["jira-url"];
    if (isFromEarlierVersion || isSameImsUrl(rootUrl, instanceConfig["baseUrl"] ?? filter["jira-url"])) {
        delete filter["root-url"];
        if (Object.keys(filter).length == 0) {
            // an empty filter is refused, none is replaced by the default
            delete instanceConfig["imsTemplatedFieldsFilter"];
        }
    }
}

/**
 * @param instanceConfig A (checked) instance config
 * @returns The web base URL and the API URL
 * @throws {InstanceConfigError} If there is no base URL. Instances created by earlier versions have none, only
 *     `root-url` in the IMS filter
 */
export function resolveJiraUrls(instanceConfig: object): { baseUrl: string; apiUrl: string } {
    if (!instanceConfig["baseUrl"] && !instanceConfig["imsTemplatedFieldsFilter"]?.["jira-url"]) {
        throw new InstanceConfigError(
            "The configuration of this Jira strategy instance is incomplete (created by an earlier version?): " +
                "an administrator has to set baseUrl to the URL of the Jira site.",
        );
    }
    return resolveForgeUrls(JIRA_URL_DESCRIPTOR, instanceConfig);
}

/**
 * The URL constraint an IMS must fulfil to match a Jira strategy instance (in addition to the IMS filter):
 * its `jira-api-url`, if set, must be the API URL the instance uses.
 */
export function jiraImsUrlConstraints(instanceConfig: object): Record<string, string> {
    return forgeImsUrlConstraints(JIRA_URL_DESCRIPTOR, instanceConfig);
}

/**
 * @returns The URL related entries of the censored instance config
 */
export function censoredJiraUrlConfig(instanceConfig: object): Record<string, unknown> {
    return {
        imsTemplatedFieldsFilter: instanceConfig["imsTemplatedFieldsFilter"],
        imsTemplateNames: instanceConfig["imsTemplateNames"] ?? null,
        baseUrl: instanceConfig["baseUrl"] ?? null,
        apiUrl: instanceConfig["apiUrl"] ?? null,
    };
}

/**
 * Checks a Jira user id: the `accountId` on Cloud, the user *key* (not the name) on Data Center
 *
 * @returns The id, or undefined if it is not a non-empty string
 */
export function toJiraId(value: unknown): string | undefined {
    return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Loads the user a token belongs to (`GET <api>/rest/api/2/myself`).
 * Redirects are rejected, as the credential must not be sent anywhere else.
 *
 * @param instanceConfig The instance config
 * @param authorization The value of the `Authorization` header
 * @returns The JSON of the user, or null if Jira does not accept the token
 * @throws If Jira cannot be reached, redirects, or the answer says nothing about the token
 */
export async function fetchJiraMyself(instanceConfig: object, authorization: string): Promise<any> {
    const response = await fetch(combineURL("rest/api/2/myself", resolveJiraUrls(instanceConfig).apiUrl), {
        method: "GET",
        headers: {
            Authorization: authorization,
            Accept: "application/json",
            "User-Agent": "gropius-login-service",
        },
        redirect: "error",
        signal: AbortSignal.timeout(15 * 1000),
    });
    return readTokenOwner(response);
}
