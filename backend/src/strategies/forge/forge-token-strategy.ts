import { HttpException, HttpStatus, Logger } from "@nestjs/common";
import type { Schema } from "jtd";
import { StrategyInstance } from "../../model/postgres/StrategyInstance.entity.js";
import { UserLoginData } from "../../model/postgres/UserLoginData.entity.js";
import { StrategiesService } from "../../model/services/strategies.service.js";
import { StrategyInstanceService } from "../../model/services/strategy-instance.service.js";
import { UserLoginDataService } from "../../model/services/user-login-data.service.js";
import { Context } from "../../util/Context.js";
import { findExistingLoginData } from "../existing-login-data.js";
import { cleanToken, TokenCheckError } from "../token-check.js";
import { type PerformAuthResult, Strategy, type StrategyUpdateAction, type StrategyVariable } from "../Strategy.js";
import {
    checkAndExtendForgeConfig,
    fetchForgeUser,
    type ForgeDescriptor,
    type ForgeUser,
    forgeImsFilterSchema,
    forgeImsUrlConstraints,
    resolveForgeUrls,
    toForgeId,
} from "./forge-config.js";

/**
 * Generic personal access token (PAT) strategy for git forges (GitLab, Gitea/Forgejo), modelled on `github-token`.
 * Only usable to add a sync token to an existing account (no login/registration).
 *
 * The token is validated by requesting `<api>/user`, which also yields the user id stored in the login data.
 */
export abstract class ForgeTokenStrategy extends Strategy {
    private readonly forgeLogger: Logger;

    protected constructor(
        protected readonly descriptor: ForgeDescriptor,
        typeName: string,
        strategiesService: StrategiesService,
        strategyInstanceService: StrategyInstanceService,
        protected readonly loginDataService: UserLoginDataService,
    ) {
        super(typeName, strategyInstanceService, strategiesService, false, true, false, false, false);
        this.forgeLogger = new Logger(`${typeName}-strategy`);
    }

    override get instanceConfigSchema(): Record<string, Schema> {
        return {
            imsTemplatedFieldsFilter: forgeImsFilterSchema(this.descriptor),
            baseUrl: { type: "string", nullable: true },
            apiUrl: { type: "string", nullable: true },
        };
    }

    override get acceptsVariables(): StrategyVariable[] {
        return [
            {
                name: "token",
                displayName: "Personal access token",
                type: "password",
            },
        ];
    }

    override get updateActions(): StrategyUpdateAction[] {
        return [
            {
                name: "update-token",
                displayName: "Update personal access token",
                variables: [
                    {
                        name: "token",
                        displayName: "Personal access token",
                        type: "password",
                    },
                ],
            },
        ];
    }

    /**
     * Checks the given instance config.
     *
     * - baseUrl: web base URL of the instance (GitLab default "https://gitlab.com"; required for Gitea
     *     unless `<type>-url` is given in imsTemplatedFieldsFilter)
     * - apiUrl: API base URL used to validate tokens. Optional, default `${baseUrl}/api/v4` resp. `${baseUrl}/api/v1`
     * - imsTemplatedFieldsFilter: Optional, default `{"<type>-url": baseUrl}`
     *
     * @param instanceConfig The instance config to check
     * @returns The extended instance config
     */
    protected override checkAndExtendInstanceConfig(instanceConfig: object): object {
        try {
            checkAndExtendForgeConfig(this.descriptor, instanceConfig);
        } catch (err: any) {
            throw new Error(`Instance config for ${this.typeName} instance invalid: ${err.message}`);
        }
        return super.checkAndExtendInstanceConfig(instanceConfig);
    }

    override async getSyncDataForLoginData(
        loginData: UserLoginData,
    ): Promise<{ token: string | null; [key: string]: any }> {
        return { token: loginData.data["token"] ?? null, type: "PAT" };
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

    override async getLoginDataDescription(loginData: UserLoginData): Promise<string> {
        return loginData.data?.username;
    }

    override getCensoredInstanceConfig(instance: StrategyInstance): object {
        return {
            imsTemplatedFieldsFilter: instance.instanceConfig["imsTemplatedFieldsFilter"],
            imsTemplateNames: instance.instanceConfig["imsTemplateNames"] ?? null,
            baseUrl: instance.instanceConfig["baseUrl"] ?? null,
            apiUrl: instance.instanceConfig["apiUrl"] ?? null,
        };
    }

    /**
     * The (normalized, string) forge user id of login data
     *
     * @param loginDataData The `data` of the login data
     * @returns The user id, undefined if unknown
     */
    protected getForgeUserId(loginDataData: object | null | undefined): string | undefined {
        return toForgeId(loginDataData?.[this.descriptor.idField]);
    }

    /**
     * Builds the login data data for a validated token. Strategies may add keys.
     *
     * @param user The user the token belongs to
     * @param token The token
     * @returns The login data data
     */
    protected buildLoginDataData(user: ForgeUser, token: string): Record<string, any> {
        return {
            [this.descriptor.idField]: user.id,
            username: user.username,
            displayName: user.displayName,
            email: user.email,
            token,
        };
    }

    /**
     * Validates the token and returns the login data for it.
     * Fails safe: an unreachable instance, a redirect or an unusable answer never yields login data.
     *
     * @param token The personal access token
     * @param strategyInstance The strategy instance (defines the URL of the instance)
     * @returns The login data data, or null if the token is invalid
     * @throws {TokenCheckError} If the instance could not be asked
     */
    private async getUserData(token: string, strategyInstance: StrategyInstance): Promise<Record<string, any> | null> {
        const trimmedToken = cleanToken(token);
        if (!trimmedToken) {
            return null;
        }
        let apiUrl: string;
        let user: ForgeUser | null;
        try {
            apiUrl = resolveForgeUrls(this.descriptor, strategyInstance.instanceConfig).apiUrl;
            // the token is sent in a request header: never follow redirects (it could be forwarded to another host)
            user = await fetchForgeUser(this.descriptor, `${apiUrl}/user`, this.descriptor.patHeaders(trimmedToken), {
                rejectRedirects: true,
                timeoutMs: 15 * 1000,
            });
        } catch (err: any) {
            this.forgeLogger.warn(`Could not validate token at ${apiUrl ?? "?"}/user: ${err?.message ?? err}`);
            throw new TokenCheckError(this.descriptor.productName);
        }
        if (!user) {
            return null;
        }
        return this.buildLoginDataData(user, trimmedToken);
    }

    override async performAuth(
        strategyInstance: StrategyInstance,
        context: Context | undefined,
        req: any,
        res: any,
    ): Promise<PerformAuthResult> {
        // Submitted as form field (POST body) by the login frontend; never read from the URL (logs, history)
        const token = req.body?.["token"];

        const userLoginData = await this.getUserData(token, strategyInstance);
        if (userLoginData == null) {
            return { result: null, returnedState: {}, info: { message: "Token invalid" } };
        }
        const loginData = await findExistingLoginData(
            this.loginDataService,
            strategyInstance,
            { [this.descriptor.idField]: this.getForgeUserId(userLoginData) },
            context,
        );

        return {
            result: {
                loginData,
                dataActiveLogin: {},
                dataUserLoginData: userLoginData,
                mayRegister: true,
            },
            returnedState: {},
            info: {},
        };
    }

    /**
     * Merges the login data data of a validated new token into the stored login data data (`update-token`)
     *
     * @param current The stored login data data
     * @param fresh The login data data of the new token
     * @returns The new login data data
     */
    protected mergeUpdatedLoginDataData(current: object, fresh: Record<string, any>): Record<string, any> {
        return { ...current, ...fresh };
    }

    override async handleAction(loginData: UserLoginData, name: string, data: Record<string, any>): Promise<void> {
        if (name === "update-token") {
            const userLoginData = await this.getUserData(data["token"], await loginData.strategyInstance);
            if (userLoginData == null) {
                throw new HttpException("Token invalid", HttpStatus.BAD_REQUEST);
            }
            const currentId = this.getForgeUserId(loginData.data);
            if (!currentId || currentId !== this.getForgeUserId(userLoginData)) {
                throw new HttpException(
                    `Token does not match the user (it belongs to another ${this.descriptor.productName} account)`,
                    HttpStatus.BAD_REQUEST,
                );
            }
            // new object: TypeORM only writes (and encrypts) changed jsonb values
            loginData.data = this.mergeUpdatedLoginDataData(loginData.data, userLoginData);
            await this.loginDataService.save(loginData);
        } else {
            throw new HttpException("Unknown action", HttpStatus.BAD_REQUEST);
        }
    }
}
