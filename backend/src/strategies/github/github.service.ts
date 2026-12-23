import { Inject, Injectable, Logger } from "@nestjs/common";
import { StrategyInstanceService } from "../../model/services/strategy-instance.service.js";
import { StrategiesService } from "../../model/services/strategies.service.js";
import * as passportGithub from "passport-github2";
import { StrategyInstance } from "../../model/postgres/StrategyInstance.entity.js";
import passport from "passport";
import { UserLoginDataService } from "../../model/services/user-login-data.service.js";
import { FlowType, type AuthResult } from "../AuthResult.js";
import { StrategyUsingPassport } from "../StrategyUsingPassport.js";
import { JwtService } from "@nestjs/jwt";
import { UserLoginData } from "../../model/postgres/UserLoginData.entity.js";
import { checkType } from "../../util/checkType.js";
import { checkUrl } from "../../util/forge-urls.js";
import type { Schema } from "jtd";
import { Context } from "../../util/Context.js";
import { OAuthSyncTokenService, oauthActiveLoginDataFromTokenResponse } from "../oauth-sync-token.service.js";
import {
    checkAndExtendGithubConfig,
    githubImsFilterSchema,
    githubImsUrlConstraints,
    resolveGithubUrls,
    toGithubId,
} from "./github-config.js";
import { checkScopes } from "../oauth-scopes.js";

/**
 * Default scopes for logins. `user:email` only returns an email if the user has a public verified email
 */
const DEFAULT_LOGIN_SCOPES = ["user:email"];
/**
 * Default scopes when registering for sync (classic OAuth apps). GitHub Apps ignore scopes.
 */
const DEFAULT_SYNC_SCOPES = ["user:email", "repo"];

@Injectable()
export class GithubStrategyService extends StrategyUsingPassport {
    private readonly loggerGithub = new Logger(GithubStrategyService.name);

    constructor(
        strategiesService: StrategiesService,
        strategyInstanceService: StrategyInstanceService,
        private readonly loginDataService: UserLoginDataService,
        stateJwtService: JwtService,
        private readonly oauthSyncTokenService: OAuthSyncTokenService,
    ) {
        super("github", strategyInstanceService, strategiesService, stateJwtService, true, true, true, true, false);
    }

    override get instanceConfigSchema(): Record<string, Schema> {
        return {
            imsTemplatedFieldsFilter: githubImsFilterSchema,
            baseUrl: { type: "string", nullable: true },
            apiUrl: { type: "string", nullable: true },
            authorizationUrl: { type: "string", nullable: true },
            tokenUrl: { type: "string", nullable: true },
            userProfileUrl: { type: "string", nullable: true },
            userEmailUrl: { type: "string", nullable: true },
            clientId: { type: "string", nullable: true },
            clientSecret: { type: "string", nullable: true },
            loginScopes: { elements: { type: "string" }, nullable: true },
            syncScopes: { elements: { type: "string" }, nullable: true },
        };
    }

    /**
     * Chechs the given config is valid for a github (or github enterprise server)
     *
     * Parameters (all optional)
     * - baseUrl: Web base URL of the GitHub instance. Default: "https://github.com".
     *     For GitHub Enterprise Server e.g. "https://ghes.example.org"
     * - apiUrl: REST API base URL. Default: "https://api.github.com" for github.com, `${baseUrl}/api/v3` otherwise
     * - imsTemplatedFieldsFilter: Fields an IMS must have to belong to this instance.
     *     Default: `{"github-url": baseUrl}`. Must contain `github-url` or the legacy `graphql-url`.
     * - authorizationUrl: Oauth authorization URL. Default: `${baseUrl}/login/oauth/authorize`
     * - tokenUrl: Oauth token url. Default: `${baseUrl}/login/oauth/access_token`
     * - userProfileUrl: URL to request the user profile from. Default: `${apiUrl}/user`
     * - userEmailUrl: URL to request the user emails from. Default: `${apiUrl}/user/emails`
     * - clientId: Id of GitHub oauth app. Default: GROPIUS_OAUTH_CLIENT_ID config variable
     * - clientSecret: secret of GitHub oaut app. Default: GROPIUS_OAUTH_CLIENT_SECRET config value
     * - loginScopes: Scopes requested for login/registration. Default: ["user:email"]
     * - syncScopes: Scopes requested when registering for sync. Default: ["user:email", "repo"]
     *
     * The URLs that are not given are derived at runtime (not stored), so changing `baseUrl` later works.
     *
     * @param instanceConfig The instance config for a github strategy instance to check
     * @returns The extended config if check successful
     */
    protected override checkAndExtendInstanceConfig(instanceConfig: object): object {
        try {
            checkAndExtendGithubConfig(instanceConfig);
            for (const key of ["authorizationUrl", "tokenUrl", "userProfileUrl", "userEmailUrl"]) {
                const value = checkType(instanceConfig, key, "string", true);
                if (value) {
                    checkUrl(value, key);
                }
                instanceConfig[key] = value ?? null;
            }
            instanceConfig["clientId"] = checkType(
                instanceConfig,
                "clientId",
                "string",
                true,
                process.env.GROPIUS_OAUTH_CLIENT_ID,
            );
            instanceConfig["clientSecret"] = checkType(
                instanceConfig,
                "clientSecret",
                "string",
                true,
                process.env.GROPIUS_OAUTH_CLIENT_SECRET,
            );
            instanceConfig["loginScopes"] = checkScopes(instanceConfig, "loginScopes");
            instanceConfig["syncScopes"] = checkScopes(instanceConfig, "syncScopes");
        } catch (err: any) {
            throw new Error("Instance config for github instance invalid: " + err.message);
        }

        return super.checkAndExtendInstanceConfig(instanceConfig);
    }

    /**
     * Resolves all URLs of the instance, including defaults derived from `baseUrl`/`apiUrl`.
     * Explicitly configured values (including the ones stored by older versions) take precedence.
     *
     * @param strategyInstance The strategy instance
     * @returns The resolved URLs
     */
    private resolveUrls(strategyInstance: StrategyInstance) {
        const config = strategyInstance.instanceConfig;
        const { baseUrl, apiUrl } = resolveGithubUrls(config);
        return {
            baseUrl,
            apiUrl,
            authorizationUrl: config["authorizationUrl"] || `${baseUrl}/login/oauth/authorize`,
            tokenUrl: config["tokenUrl"] || `${baseUrl}/login/oauth/access_token`,
            userProfileUrl: config["userProfileUrl"] || `${apiUrl}/user`,
            userEmailUrl: config["userEmailUrl"] || `${apiUrl}/user/emails`,
        };
    }

    /**
     * Returns the access token of the newest active login created by a register-sync flow.
     * Expiring tokens (GitHub Apps with expiring user tokens) are refreshed via the refresh token.
     */
    override async getSyncDataForLoginData(
        loginData: UserLoginData,
    ): Promise<{ token: string | null; [key: string]: any }> {
        const strategyInstance = await loginData.strategyInstance;
        const config = strategyInstance.instanceConfig;
        const token = await this.oauthSyncTokenService.getSyncToken(loginData, {
            tokenUrl: this.resolveUrls(strategyInstance).tokenUrl,
            clientId: config["clientId"],
            clientSecret: config["clientSecret"],
        });
        return { token, type: "OAUTH" };
    }

    override getImsUserTemplatedValuesForLoginData(loginData: UserLoginData): object {
        return {
            github_id: loginData.data["github_id"],
            github_node_id: loginData.data["github_node_id"],
            username: loginData.data["username"],
            displayName: loginData.data["displayName"],
            email: loginData.data["email"],
        };
    }

    override getImsUrlConstraintsForStrategyInstance(instance: StrategyInstance): Record<string, string> {
        return githubImsUrlConstraints(instance.instanceConfig);
    }

    override getLoginDataDataForImsUserTemplatedFields(imsUser: object): object | Promise<object> {
        return {
            github_id: toGithubId(imsUser["github_id"]),
            github_node_id: imsUser["github_node_id"] || undefined,
        };
    }

    override getUserDataSuggestion(loginData: UserLoginData): {
        username?: string;
        displayName?: string;
        email?: string;
    } {
        return {
            username: loginData.data?.username?.trim(),
            displayName: loginData.data?.displayName?.trim(),
            email: loginData.data?.email?.trim(),
        };
    }

    /**
     * Scopes to use (configurable via `loginScopes` / `syncScopes`).
     * Please note that "user:email" only returns an email if the user has a public verified email at his GitHub profile
     */
    protected override getAdditionalPassportOptions(
        strategyInstance: StrategyInstance,
        context: Context | undefined,
    ): passport.AuthenticateOptions {
        const mode = context?.flow.tryType() ?? FlowType.LOGIN;
        const config = strategyInstance.instanceConfig;
        if (mode == FlowType.REGISTER_WITH_SYNC) {
            return { scope: config["syncScopes"] ?? DEFAULT_SYNC_SCOPES };
        } else {
            return { scope: config["loginScopes"] ?? DEFAULT_LOGIN_SCOPES };
        }
    }

    /**
     * Finds the login data for the given strategy instance and the valued returned by GitHub.
     * To be executed as passport user callback.
     *
     * @param strategyInstance The instance of the GitHub strategy for which to find the user
     * @param accessToken The access token returned by GitHub
     * @param refreshToken The refreshToken returned by GitHub
     * @param params The raw token response (expiration of the token)
     * @param profile The profile data for the logged in user returned by GitHub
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
        // the library also takes the body of a redirect (302) as the profile
        const githubId = toGithubId(profile.id);
        if (githubId === undefined || !profile.username) {
            return done(null, false, { message: "Could not load user profile from GitHub" });
        }
        const dataActiveLogin = oauthActiveLoginDataFromTokenResponse(accessToken, refreshToken, params);
        const dataUserLoginData = {
            username: profile.username,
            github_id: githubId,
            github_node_id: profile.nodeId,
            email: profile.emails?.[0]?.value,
            displayName: profile.displayName,
        };
        const loginDataCandidates = await this.loginDataService.findForStrategyWithDataContaining(strategyInstance, {
            github_id: githubId,
            github_node_id: profile.nodeId,
        });
        if (loginDataCandidates.length != 1) {
            this.loggerGithub.debug("Oauth login didn't find unique login data", loginDataCandidates);
            done(null, { dataActiveLogin, dataUserLoginData, mayRegister: true }, { message: "No unique user found" });
        } else {
            const loginData = loginDataCandidates[0];
            done(null, { loginData, dataActiveLogin, dataUserLoginData, mayRegister: true }, {});
        }
    }

    public override createPassportStrategyInstance(strategyInstance: StrategyInstance): passport.Strategy {
        const urls = this.resolveUrls(strategyInstance);
        return new passportGithub.Strategy(
            {
                authorizationURL: urls.authorizationUrl,
                tokenURL: urls.tokenUrl,
                userProfileURL: urls.userProfileUrl,
                userEmailURL: urls.userEmailUrl,
                clientID: strategyInstance.instanceConfig["clientId"],
                clientSecret: strategyInstance.instanceConfig["clientSecret"],
                callbackURL: strategyInstance.callbackUrl,
                store: {
                    store: (req, state, meta, callback) => callback(null, state),
                    verify: (req, providedState, callback) => callback(null, true, providedState),
                } as any,
            } as passportGithub.StrategyOptions,
            this.passportUserCallback.bind(this, strategyInstance),
        );
    }

    override async getLoginDataDescription(loginData: UserLoginData): Promise<string> {
        return loginData.data?.username;
    }

    override getCensoredInstanceConfig(instance: StrategyInstance): object {
        const config = instance.instanceConfig;
        return {
            imsTemplatedFieldsFilter: config["imsTemplatedFieldsFilter"],
            imsTemplateNames: config["imsTemplateNames"] ?? null,
            baseUrl: config["baseUrl"] ?? null,
            apiUrl: config["apiUrl"] ?? null,
            authorizationUrl: config["authorizationUrl"] ?? null,
            tokenUrl: config["tokenUrl"] ?? null,
            userProfileUrl: config["userProfileUrl"] ?? null,
            userEmailUrl: config["userEmailUrl"] ?? null,
            clientId: config["clientId"],
            clientSecret: "**********",
            loginScopes: config["loginScopes"] ?? null,
            syncScopes: config["syncScopes"] ?? null,
        };
    }
}
