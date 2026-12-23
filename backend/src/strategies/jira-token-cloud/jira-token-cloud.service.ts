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
import { cleanToken, InstanceConfigError, TokenCheckError } from "../token-check.js";
import {
    censoredJiraUrlConfig,
    checkAndExtendJiraConfig,
    fetchJiraMyself,
    jiraImsUrlConstraints,
    jiraUrlConfigSchema,
    toJiraId,
} from "../jira/jira-config.js";

interface JiraCloudLoginData {
    jira_id: string;
    displayName: string;
    email: string;
    token: string;
}

/**
 * Strategy "jira-token-cloud": sync with an Atlassian API token of a Jira Cloud site.
 * The token is only valid together with the email of the account (HTTP Basic `email:token`).
 *
 * Login data data: `{jira_id: "<accountId>", displayName, email, token}`; Jira Cloud has no usernames.
 */
@Injectable()
export class JiraTokenCloudStrategyService extends Strategy {
    private readonly logger = new Logger(JiraTokenCloudStrategyService.name);

    constructor(
        strategiesService: StrategiesService,
        strategyInstanceService: StrategyInstanceService,
        private readonly loginDataService: UserLoginDataService,
    ) {
        super("jira-token-cloud", strategyInstanceService, strategiesService, false, true, false, false, false);
    }

    override get instanceConfigSchema(): Record<string, Schema> {
        return jiraUrlConfigSchema;
    }

    override get acceptsVariables(): StrategyVariable[] {
        return [
            {
                name: "email",
                displayName: "Email",
                type: "string",
            },
            {
                name: "token",
                displayName: "API token",
                type: "password",
            },
        ];
    }

    override get updateActions(): StrategyUpdateAction[] {
        return [
            {
                name: "update-token",
                displayName: "Update API token",
                variables: [
                    {
                        name: "token",
                        displayName: "API token",
                        type: "password",
                    },
                    {
                        name: "email",
                        displayName: "Email (if changed)",
                        type: "string",
                        nullable: true,
                    },
                ],
            },
        ];
    }

    /**
     * Checks the given instance config, see {@link checkAndExtendJiraConfig}:
     * `baseUrl` or `jira-url` in `imsTemplatedFieldsFilter` is required, `apiUrl` is optional.
     *
     * @param instanceConfig The instance config for a jira-token-cloud strategy instance to check
     * @returns The extended config if check successful
     */
    protected override checkAndExtendInstanceConfig(instanceConfig: object): object {
        try {
            checkAndExtendJiraConfig(instanceConfig);
        } catch (err: any) {
            throw new Error(`Instance config for ${this.typeName} instance invalid: ${err.message}`);
        }
        return super.checkAndExtendInstanceConfig(instanceConfig);
    }

    override async getSyncDataForLoginData(
        loginData: UserLoginData,
    ): Promise<{ token: string | null; [key: string]: any }> {
        const token = loginData.data["token"];
        const email = loginData.data["email"];
        if (!token || !email) {
            return { token: null, type: "PAT", message: "The Jira API token or its email is missing" };
        }
        return { token, type: "PAT", email };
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

    override async getLoginDataDescription(loginData: UserLoginData): Promise<string> {
        return loginData.data?.email;
    }

    override getCensoredInstanceConfig(instance: StrategyInstance): object {
        return censoredJiraUrlConfig(instance.instanceConfig);
    }

    /**
     * Validates the credentials and returns the login data for them.
     * Fails safe: an unreachable site, a redirect or an unusable answer never yields login data.
     *
     * @param token The API token
     * @param email The email of the Atlassian account
     * @param strategyInstance The strategy instance (defines the URL of the site)
     * @returns The login data data, or null if the credentials are invalid
     * @throws {TokenCheckError} If Jira could not be asked
     * @throws {InstanceConfigError} If the strategy instance has no base URL
     */
    private async getUserData(
        token: unknown,
        email: unknown,
        strategyInstance: StrategyInstance,
    ): Promise<JiraCloudLoginData | null> {
        const jiraToken = cleanToken(token);
        const cleanEmail = typeof email === "string" ? email.trim() : "";
        if (!jiraToken || !cleanEmail) {
            return null;
        }
        const credentials = Buffer.from(`${cleanEmail}:${jiraToken}`, "utf8").toString("base64");
        let userData: any;
        try {
            userData = await fetchJiraMyself(strategyInstance.instanceConfig, `Basic ${credentials}`);
        } catch (err: any) {
            if (err instanceof InstanceConfigError) {
                throw err;
            }
            this.logger.warn(`Could not validate a Jira API token: ${err?.message ?? err}`);
            throw new TokenCheckError("Jira");
        }
        const jiraId = toJiraId(userData?.accountId);
        if (!jiraId) {
            return null;
        }
        return { jira_id: jiraId, displayName: userData.displayName, email: cleanEmail, token: jiraToken };
    }

    override async performAuth(
        strategyInstance: StrategyInstance,
        context: Context | undefined,
        req: any,
        res: any,
    ): Promise<PerformAuthResult> {
        // Submitted as form field (POST body) by the login frontend; never read from the URL (logs, history)
        const token = req.body?.["token"];
        const email = req.body?.["email"];

        const userLoginData = await this.getUserData(token, email, strategyInstance);
        if (userLoginData == null) {
            return { result: null, returnedState: {}, info: { message: "Token invalid" } };
        }
        const loginData = await findExistingLoginData(
            this.loginDataService,
            strategyInstance,
            { jira_id: userLoginData.jira_id },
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
            const email = data["email"] || loginData.data["email"];
            const userLoginData = await this.getUserData(data["token"], email, await loginData.strategyInstance);
            if (userLoginData == null) {
                throw new HttpException("Token invalid", HttpStatus.BAD_REQUEST);
            }
            if (loginData.data["jira_id"] !== userLoginData.jira_id) {
                throw new HttpException("Token does not match the user", HttpStatus.BAD_REQUEST);
            }
            // new object: TypeORM only writes (and encrypts) changed jsonb values
            loginData.data = { ...loginData.data, ...userLoginData };
            await this.loginDataService.save(loginData);
        } else {
            throw new HttpException("Unknown action", HttpStatus.BAD_REQUEST);
        }
    }
}
