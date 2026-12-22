import { Inject, Injectable, Logger } from "@nestjs/common";
import { StrategyInstanceService } from "../../model/services/strategy-instance.service.js";
import { StrategiesService } from "../../model/services/strategies.service.js";
import passportJira from "passport-atlassian-oauth2";
import { StrategyInstance } from "../../model/postgres/StrategyInstance.entity.js";
import passport from "passport";
import { UserLoginDataService } from "../../model/services/user-login-data.service.js";
import type { AuthResult } from "../AuthResult.js";
import { StrategyUsingPassport } from "../StrategyUsingPassport.js";
import { JwtService } from "@nestjs/jwt";
import { UserLoginData } from "../../model/postgres/UserLoginData.entity.js";
import { checkType } from "../../util/checkType.js";
import { normalizeUrlForComparison } from "../../util/forge-urls.js";
import { OAuthSyncTokenService, oauthActiveLoginDataFromTokenResponse } from "../oauth-sync-token.service.js";
import {
    censoredJiraUrlConfig,
    checkAndExtendJiraConfig,
    jiraImsUrlConstraints,
    jiraUrlConfigSchema,
    resolveJiraUrls,
    toJiraId,
} from "./jira-config.js";
import type { Schema } from "jtd";

/**
 * A site from Atlassian's accessible-resources. `id` is the cloud id used in API URLs
 */
interface AtlassianSite {
    id: string;
    url: string;
    name: string;
    scopes: string[];
}

/**
 * How long the sites of an access token are reused, so that a revoked authorization is noticed before the token expires
 */
const SITES_CACHE_MS = 5 * 60 * 1000;

/**
 * Access tokens tried for one token request (a rejected token is refreshed, or that of another login is used)
 */
const MAX_TOKEN_ATTEMPTS = 3;

/**
 * Strategy "jira": Atlassian OAuth 2.0 (3LO) for Jira Cloud, for login and sync.
 *
 * - Stores `{accessToken, refreshToken, expiresAt}` in the active login. Sync tokens are handed out by
 *   {@link OAuthSyncTokenService}, which refreshes them (Atlassian rotates refresh tokens).
 * - One authorization can cover several sites, or not the one of the strategy instance: the sync only gets a token
 *   together with the cloud id of the site `jira-url`.
 * - Login data data: `{jira_id: "<accountId>", displayName, email}`; Jira Cloud has no usernames.
 */

@Injectable()
export class JiraStrategyService extends StrategyUsingPassport {
    private readonly loggerJira = new Logger(JiraStrategyService.name);
    /** Login data id -> sites of the last used access token of the login data */
    private readonly sitesCache = new Map<string, { token: string; sites: AtlassianSite[]; until: number }>();

    constructor(
        strategiesService: StrategiesService,
        strategyInstanceService: StrategyInstanceService,
        private readonly loginDataService: UserLoginDataService,
        stateJwtService: JwtService,
        private readonly oauthSyncTokenService: OAuthSyncTokenService,
    ) {
        super("jira", strategyInstanceService, strategiesService, stateJwtService, true, true, true, true, false);
    }

    override get instanceConfigSchema(): Record<string, Schema> {
        return {
            ...jiraUrlConfigSchema,
            authorizationUrl: { type: "string", nullable: true },
            tokenUrl: { type: "string", nullable: true },
            cloudIdUrl: { type: "string", nullable: true },
            userProfileUrl: { type: "string", nullable: true },
            clientId: { type: "string", nullable: true },
            clientSecret: { type: "string", nullable: true },
        };
    }

    /**
     * Checks the given config is valid for Jira Cloud
     *
     * - baseUrl, imsTemplatedFieldsFilter, apiUrl: see {@link checkAndExtendJiraConfig}; the URL of the site
     *     (e.g. "https://acme.atlassian.net") must be given in `baseUrl` or as `jira-url` in the filter
     * - authorizationUrl: OAuth authorization URL. Optional, default: "https://auth.atlassian.com/authorize"
     * - tokenUrl: OAuth token URL. Optional, default: "https://auth.atlassian.com/oauth/token"
     * - cloudIdUrl: URL listing the sites a token can access.
     *     Optional, default: "https://api.atlassian.com/oauth/token/accessible-resources"
     * - userProfileUrl: URL to request user profile info from. Optional, default: "https://api.atlassian.com/me"
     * - clientId: Id of the Atlassian OAuth app. Optional, default: GROPIUS_OAUTH_CLIENT_ID config variable
     * - clientSecret: Secret of the Atlassian OAuth app. Optional, default: GROPIUS_OAUTH_CLIENT_SECRET config variable
     *
     * @param instanceConfig The instance config for a jira strategy instance to check
     * @returns The extended config (with default parameters for Atlassian) if check successful
     */
    protected override checkAndExtendInstanceConfig(instanceConfig: object): object {
        const resultingConfig = instanceConfig;

        try {
            checkAndExtendJiraConfig(resultingConfig);
            resultingConfig["authorizationUrl"] = checkType(
                instanceConfig,
                "authorizationUrl",
                "string",
                true,
                "https://auth.atlassian.com/authorize",
            );
            resultingConfig["tokenUrl"] = checkType(
                instanceConfig,
                "tokenUrl",
                "string",
                true,
                "https://auth.atlassian.com/oauth/token",
            );
            resultingConfig["cloudIdUrl"] = checkType(
                instanceConfig,
                "cloudIdUrl",
                "string",
                true,
                "https://api.atlassian.com/oauth/token/accessible-resources",
            );
            resultingConfig["userProfileUrl"] = checkType(instanceConfig, "userProfileUrl", "string", true);
            resultingConfig["clientId"] = checkType(
                instanceConfig,
                "clientId",
                "string",
                true,
                process.env.GROPIUS_OAUTH_CLIENT_ID,
            );
            resultingConfig["clientSecret"] = checkType(
                instanceConfig,
                "clientSecret",
                "string",
                true,
                process.env.GROPIUS_OAUTH_CLIENT_SECRET,
            );
            for (const key of ["authorizationUrl", "tokenUrl", "cloudIdUrl", "userProfileUrl"]) {
                if (resultingConfig[key]) {
                    new URL(resultingConfig[key]);
                }
            }
        } catch (err: any) {
            throw new Error("Instance config for jira instance invalid: " + err.message);
        }

        return super.checkAndExtendInstanceConfig(instanceConfig);
    }

    override async getSyncDataForLoginData(
        loginData: UserLoginData,
    ): Promise<{ token: string | null; [key: string]: any }> {
        const strategyInstance = await loginData.strategyInstance;
        const config = strategyInstance.instanceConfig;
        const jiraUrl = resolveJiraUrls(config).baseUrl;
        const rejectedTokens = new Set<string>();
        for (let attempt = 0; attempt < MAX_TOKEN_ATTEMPTS; attempt++) {
            const token = await this.oauthSyncTokenService.getSyncToken(
                loginData,
                {
                    tokenUrl: config["tokenUrl"],
                    clientId: config["clientId"],
                    clientSecret: config["clientSecret"],
                    // Atlassian's answer to a used or revoked refresh token, besides the documented `invalid_grant`
                    additionalPermanentErrors: ["unauthorized_client"],
                    jsonBody: true,
                    rejectRedirects: true,
                },
                rejectedTokens,
            );
            if (!token) {
                return this.noToken(
                    "No usable Atlassian access token (not authorized for sync, authorization revoked or expired, " +
                        "or Atlassian could not be reached to refresh it)",
                );
            }
            let sites: AtlassianSite[] | null;
            try {
                sites = await this.getSites(loginData.id, config["cloudIdUrl"], token);
            } catch (err: any) {
                this.loggerJira.warn(`Could not load the sites of login data ${loginData.id}: ${err?.message ?? err}`);
                return this.noToken("Could not load the accessible Jira sites from Atlassian");
            }
            if (!sites) {
                this.loggerJira.log(`Atlassian rejected the access token of login data ${loginData.id}`);
                rejectedTokens.add(token);
                continue;
            }
            const expectedUrl = normalizeUrlForComparison(jiraUrl);
            const cloudIds = sites.filter((site) => normalizeUrlForComparison(site.url) === expectedUrl);
            if (cloudIds.length == 0) {
                return this.noToken(
                    `The Atlassian authorization does not include the Jira site ${jiraUrl}; ` +
                        "authorize again and select this site",
                );
            }
            return { token, type: "OAUTH", cloudIds };
        }
        return this.noToken("Atlassian rejected the access token");
    }

    private noToken(message: string): { token: null; type: "OAUTH"; message: string } {
        return { token: null, type: "OAUTH", message };
    }

    /**
     * Loads the sites an access token can access, or returns the cached ones of the same token.
     *
     * @param loginDataId The id of the login data the token belongs to (cache key)
     * @param url The URL of accessible-resources
     * @param token The access token
     * @returns The sites, or null if Atlassian rejects the token (401)
     * @throws If the sites cannot be determined (e.g. network, 429, 5xx) and none are cached;
     *     this says nothing about the token
     */
    private async getSites(loginDataId: string, url: string, token: string): Promise<AtlassianSite[] | null> {
        const entry = this.sitesCache.get(loginDataId);
        const cached = entry?.token === token ? entry : undefined;
        if (cached && cached.until > Date.now()) {
            return cached.sites;
        }
        let resources: unknown;
        try {
            const response = await fetch(url, {
                headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
                redirect: "error",
                signal: AbortSignal.timeout(15 * 1000),
            });
            if (response.status == 401) {
                this.sitesCache.delete(loginDataId);
                return null;
            }
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            resources = await response.json();
            if (!Array.isArray(resources)) {
                throw new Error("unexpected answer");
            }
        } catch (err: any) {
            if (cached) {
                this.loggerJira.warn(`Using cached sites of login data ${loginDataId}: ${err?.message ?? err}`);
                return cached.sites;
            }
            throw err;
        }
        const sites = (resources as any[])
            .filter((site) => typeof site?.id === "string" && typeof site.url === "string")
            .map(({ id, url, name, scopes }) => ({ id, url, name: name ?? url, scopes: scopes ?? [] }));
        this.sitesCache.set(loginDataId, { token, sites, until: Date.now() + SITES_CACHE_MS });
        return sites;
    }

    override getImsUserTemplatedValuesForLoginData(loginData: UserLoginData): object {
        return {
            jira_id: loginData.data["jira_id"],
            displayName: loginData.data["displayName"],
            email: loginData.data["email"],
        };
    }

    override getImsUrlConstraintsForStrategyInstance(instance: StrategyInstance): Record<string, string> {
        return jiraImsUrlConstraints(instance.instanceConfig);
    }

    override getLoginDataDataForImsUserTemplatedFields(imsUser: object): object {
        return {
            jira_id: toJiraId(imsUser["jira_id"]),
        };
    }

    override getUserDataSuggestion(loginData: UserLoginData): {
        username?: string;
        displayName?: string;
        email?: string;
    } {
        return {
            displayName: loginData.data?.displayName?.trim(),
            email: loginData.data?.email?.trim(),
        };
    }

    /**
     * Finds the login data for the given strategy instance and the valued returned by Jira.
     * To be executed as passport user callback.
     *
     * @param strategyInstance The instance of the Jira strategy for which to find the user
     * @param accessToken The access token returned by Jira
     * @param refreshToken The refreshToken returned by Jira
     * @param params The raw token response (expiration of the token)
     * @param profile The profile data for the logged in user returned by Jira
     * @param done The done function to be called with the found login data or the error
     */
    protected async passportUserCallback(
        strategyInstance: StrategyInstance,
        accessToken: string,
        refreshToken: string,
        params: Record<string, any>,
        profile: any,
        done: (err, user: AuthResult | false, info) => void,
    ) {
        try {
            const jiraId = toJiraId(profile?.id);
            if (!jiraId) {
                return done(null, false, { message: "Could not load user profile from Atlassian" });
            }
            const dataActiveLogin = oauthActiveLoginDataFromTokenResponse(accessToken, refreshToken, params);
            const dataUserLoginData = {
                jira_id: jiraId,
                email: profile.email,
                displayName: profile.displayName,
            };
            const loginDataCandidates = await this.loginDataService.findForStrategyWithDataContaining(
                strategyInstance,
                { jira_id: jiraId },
            );
            if (loginDataCandidates.length != 1) {
                this.loggerJira.debug("Oauth login didn't find unique login data", loginDataCandidates.length);
                done(
                    null,
                    { dataActiveLogin, dataUserLoginData, mayRegister: true },
                    { message: "No unique user found" },
                );
            } else {
                const loginData = loginDataCandidates[0];
                done(null, { loginData, dataActiveLogin, dataUserLoginData, mayRegister: true }, {});
            }
        } catch (err: any) {
            this.loggerJira.warn("Error while processing the Atlassian login", err);
            done(err, false, {});
        }
    }

    public override createPassportStrategyInstance(strategyInstance: StrategyInstance): passport.Strategy {
        const configData = strategyInstance.instanceConfig;
        const config = {
            authorizationURL: configData["authorizationUrl"],
            tokenURL: configData["tokenUrl"],
            profileURL: configData["userProfileUrl"],
            accessibleResourcesURL: configData["cloudIdUrl"],
            clientID: configData["clientId"],
            clientSecret: configData["clientSecret"],
            callbackURL: strategyInstance.callbackUrl,
            scope: ["offline_access", "read:jira-user", "read:me", "read:jira-work", "write:jira-work"],
            store: {
                store: (req, state, meta, callback) => callback(null, state),
                verify: (req, providedState, callback) => callback(null, true, providedState),
            } as any,
        };
        for (const key in config) {
            if (config[key] === undefined) {
                delete config[key];
            }
        }
        return new passportJira(config, this.passportUserCallback.bind(this, strategyInstance));
    }

    override async getLoginDataDescription(loginData: UserLoginData): Promise<string> {
        return loginData.data?.email || loginData.data?.displayName;
    }

    override getCensoredInstanceConfig(instance: StrategyInstance): object {
        return {
            ...censoredJiraUrlConfig(instance.instanceConfig),
            authorizationUrl: instance.instanceConfig["authorizationUrl"],
            tokenUrl: instance.instanceConfig["tokenUrl"],
            cloudIdUrl: instance.instanceConfig["cloudIdUrl"],
            userProfileUrl: instance.instanceConfig["userProfileUrl"],
            clientId: instance.instanceConfig["clientId"],
            clientSecret: "**********",
        };
    }
}
