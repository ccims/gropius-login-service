import { HttpException, HttpStatus, Injectable, Logger } from "@nestjs/common";
import { type PerformAuthResult, Strategy, type StrategyUpdateAction, type StrategyVariable } from "../Strategy.js";
import { StrategyInstance } from "../../model/postgres/StrategyInstance.entity.js";
import type { Schema } from "jtd";
import { StrategiesService } from "../../model/services/strategies.service.js";
import { StrategyInstanceService } from "../../model/services/strategy-instance.service.js";
import { UserLoginData } from "../../model/postgres/UserLoginData.entity.js";
import { UserLoginDataService } from "../../model/services/user-login-data.service.js";
import { Context } from "../../util/Context.js";
import { findExistingLoginData } from "../existing-login-data.js";
import { cleanToken, readTokenOwner, TokenCheckError } from "../token-check.js";
import {
    checkAndExtendGithubConfig,
    githubImsFilterSchema,
    githubImsUrlConstraints,
    resolveGithubUrls,
    toGithubId,
} from "../github/github-config.js";

@Injectable()
export class GithubTokenStrategyService extends Strategy {
    private readonly logger = new Logger(GithubTokenStrategyService.name);

    constructor(
        strategiesService: StrategiesService,
        strategyInstanceService: StrategyInstanceService,
        private readonly loginDataService: UserLoginDataService,
    ) {
        super("github-token", strategyInstanceService, strategiesService, false, true, false, false, false);
    }

    override get instanceConfigSchema(): Record<string, Schema> {
        return {
            imsTemplatedFieldsFilter: githubImsFilterSchema,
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
     * Chechs the given config is valid for a github (or github enterprise server)
     *
     * Parameters (all optional)
     * - baseUrl: Web base URL of the GitHub instance. Default: "https://github.com"
     * - apiUrl: REST API base URL, used to validate tokens.
     *     Default: "https://api.github.com" for github.com, `${baseUrl}/api/v3` otherwise
     * - imsTemplatedFieldsFilter: Fields an IMS must have to belong to this instance.
     *     Default: `{"github-url": baseUrl}`. Must contain `github-url` or the legacy `graphql-url`.
     *     If only the legacy `graphql-url` is given, base and API URL are derived from it.
     *
     * @param instanceConfig The instance config for a github-token strategy instance to check
     * @returns The extended config if check successful
     */
    protected override checkAndExtendInstanceConfig(instanceConfig: object): object {
        try {
            checkAndExtendGithubConfig(instanceConfig);
        } catch (err: any) {
            throw new Error("Instance config for github-token instance invalid: " + err.message);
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
     * Validates the token and returns the login data for it.
     *
     * @param token The personal access token
     * @param strategyInstance The strategy instance (defines the URL of the instance)
     * @returns The login data data, or null if the token is invalid
     * @throws {TokenCheckError} If GitHub could not be asked
     */
    private async getUserData(
        token: string,
        strategyInstance: StrategyInstance,
    ): Promise<{
        github_id: number;
        github_node_id: string;
        username: string;
        displayName: string;
        email: string;
        token: string;
    } | null> {
        const githubToken = cleanToken(token);
        if (!githubToken) {
            return null;
        }
        // REST works the same for github.com (https://api.github.com/user)
        // and GitHub Enterprise Server (https://HOST/api/v3/user)
        const { apiUrl } = resolveGithubUrls(strategyInstance.instanceConfig);
        let userData: any;
        try {
            const response = await fetch(`${apiUrl}/user`, {
                method: "GET",
                headers: {
                    Authorization: `Bearer ${githubToken}`,
                    Accept: "application/vnd.github+json",
                    "User-Agent": "gropius-login-service",
                },
                redirect: "error",
                signal: AbortSignal.timeout(30 * 1000),
            });
            userData = await readTokenOwner(response);
        } catch (err: any) {
            this.logger.warn(`Could not validate token at ${apiUrl}/user: ${err?.message ?? err}`);
            throw new TokenCheckError("GitHub");
        }
        const githubId = toGithubId(userData?.id);
        if (githubId === undefined || !userData?.login) {
            return null;
        }

        return {
            github_id: githubId,
            github_node_id: userData.node_id,
            username: userData.login,
            displayName: userData.name ?? userData.login,
            email: userData.email ?? undefined,
            token: githubToken,
        };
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
            { github_id: userLoginData.github_id },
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

    override async handleAction(loginData: UserLoginData, name: string, data: Record<string, any>): Promise<void> {
        if (name === "update-token") {
            const token = data["token"];
            const userLoginData = await this.getUserData(token, await loginData.strategyInstance);
            if (userLoginData == null) {
                throw new HttpException("Token invalid", HttpStatus.BAD_REQUEST);
            }
            if (loginData.data["github_id"] !== userLoginData.github_id) {
                throw new HttpException("Token does not match the user", HttpStatus.BAD_REQUEST);
            }
            loginData.data["token"] = userLoginData.token;
            await this.loginDataService.save(loginData);
        } else {
            throw new HttpException("Unknown action", HttpStatus.BAD_REQUEST);
        }
    }
}
