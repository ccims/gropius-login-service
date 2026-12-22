import { Logger } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import passport from "passport";
import OAuth2Strategy from "passport-oauth2";
import type { Schema } from "jtd";
import { StrategyInstance } from "../../model/postgres/StrategyInstance.entity.js";
import { UserLoginData } from "../../model/postgres/UserLoginData.entity.js";
import { StrategiesService } from "../../model/services/strategies.service.js";
import { StrategyInstanceService } from "../../model/services/strategy-instance.service.js";
import { UserLoginDataService } from "../../model/services/user-login-data.service.js";
import { Context } from "../../util/Context.js";
import { checkType } from "../../util/checkType.js";
import { checkUrl } from "../../util/forge-urls.js";
import { FlowType, type AuthResult } from "../AuthResult.js";
import { StrategyUsingPassport } from "../StrategyUsingPassport.js";
import { OAuthSyncTokenService, oauthActiveLoginDataFromTokenResponse } from "../oauth-sync-token.service.js";
import { checkScopes } from "../oauth-scopes.js";
import {
    checkAndExtendForgeConfig,
    fetchForgeUser,
    type ForgeDescriptor,
    forgeImsFilterSchema,
    forgeImsUrlConstraints,
    resolveForgeUrls,
    toForgeId,
} from "./forge-config.js";

/**
 * Generic OAuth2 login + sync strategy for git forges (GitLab, Gitea/Forgejo) using `passport-oauth2`.
 *
 * - Login/registration requests the `loginScopes`, register-sync requests the `syncScopes`.
 * - Stores `{accessToken, refreshToken, expiresAt}` in the active login.
 * - Hands out sync tokens via {@link OAuthSyncTokenService}, which refreshes them proactively
 *   (persisting rotated refresh tokens) and invalidates active logins whose refresh token is rejected.
 * - Login data: `{username, <type>_id: "<numeric id as string>", email, displayName}`,
 *   matched with the IMSUser templated field `<type>_id` (JSON string).
 */
export abstract class ForgeOAuthStrategy extends StrategyUsingPassport {
    private readonly forgeLogger: Logger;

    protected constructor(
        protected readonly descriptor: ForgeDescriptor,
        strategiesService: StrategiesService,
        strategyInstanceService: StrategyInstanceService,
        protected readonly loginDataService: UserLoginDataService,
        stateJwtService: JwtService,
        protected readonly oauthSyncTokenService: OAuthSyncTokenService,
    ) {
        super(
            descriptor.type,
            strategyInstanceService,
            strategiesService,
            stateJwtService,
            true,
            true,
            true,
            true,
            false,
        );
        this.forgeLogger = new Logger(`${descriptor.type}-strategy`);
    }

    override get instanceConfigSchema(): Record<string, Schema> {
        return {
            imsTemplatedFieldsFilter: forgeImsFilterSchema(this.descriptor),
            baseUrl: { type: "string", nullable: true },
            apiUrl: { type: "string", nullable: true },
            clientId: { type: "string" },
            clientSecret: { type: "string" },
            authorizationUrl: { type: "string", nullable: true },
            tokenUrl: { type: "string", nullable: true },
            userProfileUrl: { type: "string", nullable: true },
            loginScopes: { elements: { type: "string" }, nullable: true },
            syncScopes: { elements: { type: "string" }, nullable: true },
        };
    }

    /**
     * Checks the given instance config.
     *
     * - baseUrl: web base URL of the instance (GitLab default "https://gitlab.com"; required for Gitea
     *     unless `<type>-url` is given in imsTemplatedFieldsFilter)
     * - apiUrl: API base URL. Optional, default `${baseUrl}/api/v4` (GitLab) / `${baseUrl}/api/v1` (Gitea)
     * - imsTemplatedFieldsFilter: Optional, default `{"<type>-url": baseUrl}`
     * - clientId, clientSecret: Credentials of the OAuth application registered on the instance. Required.
     *     Its redirect URI must be the callback URL of the strategy instance.
     * - authorizationUrl, tokenUrl, userProfileUrl: Optional overrides of the derived URLs
     * - loginScopes, syncScopes: Optional overrides of the requested scopes
     *
     * @param instanceConfig The instance config to check
     * @returns The extended instance config
     */
    protected override checkAndExtendInstanceConfig(instanceConfig: object): object {
        try {
            checkAndExtendForgeConfig(this.descriptor, instanceConfig);
            instanceConfig["clientId"] = checkType(instanceConfig, "clientId", "string");
            instanceConfig["clientSecret"] = checkType(instanceConfig, "clientSecret", "string");
            for (const key of ["authorizationUrl", "tokenUrl", "userProfileUrl"]) {
                const value = checkType(instanceConfig, key, "string", true);
                if (value) {
                    checkUrl(value, key);
                }
                instanceConfig[key] = value ?? null;
            }
            instanceConfig["loginScopes"] = checkScopes(instanceConfig, "loginScopes");
            instanceConfig["syncScopes"] = checkScopes(instanceConfig, "syncScopes");
        } catch (err: any) {
            throw new Error(`Instance config for ${this.typeName} instance invalid: ${err.message}`);
        }
        return super.checkAndExtendInstanceConfig(instanceConfig);
    }

    /**
     * Resolves the URLs of the instance, applying the defaults derived from `baseUrl` / `apiUrl`
     *
     * @param strategyInstance The strategy instance
     * @returns The URLs to use
     */
    protected resolveUrls(strategyInstance: StrategyInstance) {
        const config = strategyInstance.instanceConfig;
        const { baseUrl, apiUrl } = resolveForgeUrls(this.descriptor, config);
        return {
            baseUrl,
            apiUrl,
            authorizationUrl: config["authorizationUrl"] || `${baseUrl}${this.descriptor.authorizePath}`,
            tokenUrl: config["tokenUrl"] || `${baseUrl}${this.descriptor.tokenPath}`,
            userProfileUrl: config["userProfileUrl"] || `${apiUrl}/user`,
        };
    }

    protected override getAdditionalPassportOptions(
        strategyInstance: StrategyInstance,
        context: Context | undefined,
    ): passport.AuthenticateOptions {
        const mode = context?.flow.tryType() ?? FlowType.LOGIN;
        const config = strategyInstance.instanceConfig;
        if (mode == FlowType.REGISTER_WITH_SYNC) {
            return { scope: config["syncScopes"] ?? this.descriptor.defaultSyncScopes };
        }
        const defaultLoginScopes = strategyInstance.isSyncActive
            ? this.descriptor.defaultLoginScopes
            : (this.descriptor.defaultLoginScopesWithoutSync ?? this.descriptor.defaultLoginScopes);
        return { scope: config["loginScopes"] ?? defaultLoginScopes };
    }

    /**
     * Passport verify callback: loads the user profile and finds the login data.
     */
    protected async passportUserCallback(
        strategyInstance: StrategyInstance,
        accessToken: string,
        refreshToken: string,
        params: Record<string, any>,
        profile: unknown,
        done: (err, user: AuthResult | false, info) => void,
    ) {
        try {
            const urls = this.resolveUrls(strategyInstance);
            const user = await fetchForgeUser(this.descriptor, urls.userProfileUrl, {
                Authorization: `Bearer ${accessToken}`,
            }).catch((err: any) => {
                this.forgeLogger.warn(`Could not load the user profile: ${err?.message ?? err}`);
                return null;
            });
            if (!user) {
                return done(null, false, {
                    message: `Could not load user profile from ${this.descriptor.displayName}`,
                });
            }
            const dataActiveLogin = oauthActiveLoginDataFromTokenResponse(accessToken, refreshToken, params);
            const dataUserLoginData = {
                username: user.username,
                [this.descriptor.idField]: user.id,
                email: user.email,
                displayName: user.displayName,
            };
            const loginDataCandidates = await this.loginDataService.findForStrategyWithDataContaining(
                strategyInstance,
                { [this.descriptor.idField]: user.id },
            );
            if (loginDataCandidates.length != 1) {
                this.forgeLogger.debug("Oauth login didn't find unique login data", loginDataCandidates.length);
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
            this.forgeLogger.warn(`Error while loading user from ${this.descriptor.displayName}`, err);
            done(err, false, {});
        }
    }

    public override createPassportStrategyInstance(strategyInstance: StrategyInstance): passport.Strategy {
        const urls = this.resolveUrls(strategyInstance);
        return new OAuth2Strategy(
            {
                authorizationURL: urls.authorizationUrl,
                tokenURL: urls.tokenUrl,
                clientID: strategyInstance.instanceConfig["clientId"],
                clientSecret: strategyInstance.instanceConfig["clientSecret"],
                callbackURL: strategyInstance.callbackUrl,
                scopeSeparator: " ",
                skipUserProfile: true,
                store: {
                    store: (req, state, meta, callback) => callback(null, state),
                    verify: (req, providedState, callback) => callback(null, true, providedState),
                } as any,
            } as OAuth2Strategy.StrategyOptions,
            this.passportUserCallback.bind(this, strategyInstance),
        );
    }

    override async getSyncDataForLoginData(
        loginData: UserLoginData,
    ): Promise<{ token: string | null; [key: string]: any }> {
        const strategyInstance = await loginData.strategyInstance;
        const config = strategyInstance.instanceConfig;
        const token = await this.oauthSyncTokenService.getSyncToken(loginData, {
            tokenUrl: this.resolveUrls(strategyInstance).tokenUrl,
            clientId: config["clientId"],
            clientSecret: config["clientSecret"],
            redirectUri: this.descriptor.sendRedirectUriOnRefresh ? strategyInstance.callbackUrl : undefined,
            additionalPermanentErrors: this.descriptor.additionalPermanentRefreshErrors,
        });
        return { token, type: "OAUTH" };
    }

    override getImsUserTemplatedValuesForLoginData(loginData: UserLoginData): object {
        return {
            [this.descriptor.idField]: loginData.data[this.descriptor.idField],
            username: loginData.data["username"],
            displayName: loginData.data["displayName"],
            email: loginData.data["email"],
        };
    }

    override getImsUrlConstraintsForStrategyInstance(instance: StrategyInstance): Record<string, string> {
        return forgeImsUrlConstraints(this.descriptor, instance.instanceConfig);
    }

    override getLoginDataDataForImsUserTemplatedFields(imsUser: object): object {
        return {
            [this.descriptor.idField]: toForgeId(imsUser[this.descriptor.idField]),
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
            clientId: config["clientId"],
            clientSecret: "**********",
            authorizationUrl: config["authorizationUrl"] ?? null,
            tokenUrl: config["tokenUrl"] ?? null,
            userProfileUrl: config["userProfileUrl"] ?? null,
            loginScopes: config["loginScopes"] ?? null,
            syncScopes: config["syncScopes"] ?? null,
        };
    }
}
