import { Injectable, Logger } from "@nestjs/common";
import type { EntityManager } from "typeorm";
import { ActiveLogin } from "../model/postgres/ActiveLogin.entity.js";
import { LoginUser } from "../model/postgres/LoginUser.entity.js";
import { StrategyInstance } from "../model/postgres/StrategyInstance.entity.js";
import { LoginState, UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { UserLoginDataService } from "../model/services/user-login-data.service.js";
import { AccountLockService } from "./account-lock.service.js";
import { findExistingLoginData } from "./existing-login-data.js";
import { type AuthResult, FlowType } from "./AuthResult.js";
import { Strategy } from "./Strategy.js";
import { OAuthHttpException } from "../errors/OAuthHttpException.js";
import { AuthException } from "../errors/AuthException.js";
import { Context } from "../util/Context.js";
import { LINKED_TO_OTHER_USER_MESSAGE } from "../backend-services/backend-user.service.js";

/**
 * Keys of login data / active login data that hold credentials and must not be logged
 */
const SECRET_KEYS = ["token", "refreshToken", "accessToken"];

/**
 * Returns a shallow copy of the given data with credential values replaced, for logging
 *
 * @param data The login data data (or any object)
 * @returns The copy safe to log
 */
export function redactSecrets(data: unknown): unknown {
    if (data === null || typeof data !== "object" || Array.isArray(data)) {
        return data;
    }
    const copy = { ...data };
    for (const key of SECRET_KEYS) {
        if (copy[key] !== undefined && copy[key] !== null) {
            copy[key] = "[REDACTED]";
        }
    }
    return copy;
}

/**
 * Contains the logic how the system is supposed to create and link
 * login data and active logins when users authenticate.
 * Defines how the sign up and sign in prcess work from the point
 * when passport has processed the request and returned information about the credentials
 */
@Injectable()
export class PerformAuthFunctionService {
    private readonly logger = new Logger(PerformAuthFunctionService.name);
    constructor(
        private readonly accountLockService: AccountLockService,
        private readonly userLoginDataService: UserLoginDataService,
    ) {}

    /**
     * Checks whether the strategy instance may be used for what the flow is asking for.
     *
     * @param context The context of the request, its flow determines what is asked for
     * @param instance The strategy instance the user authenticated with
     * @param strategy The strategy of that instance
     * @returns The reason it is not allowed, or null if it is
     */
    public checkFunctionIsAllowed(context: Context, instance: StrategyInstance, strategy: Strategy): string | null {
        const type = context.flow.getType();

        if (type == FlowType.REGISTER_WITH_SYNC && !strategy.canSync) {
            context.flow.setType(FlowType.REGISTER);
        }
        if (context.flow.isLinkFlow()) {
            return null;
        }
        if (!strategy.canLoginRegister) {
            return "This strategy type does not support login/registration.";
        }
        if (!instance.isLoginActive) {
            return "Login using this strategy instance not enabled";
        }
        // the flow type may have been changed above, so it has to be read again
        const requestedType = context.flow.getType();
        const isSelfRegister = requestedType == FlowType.REGISTER || requestedType == FlowType.REGISTER_WITH_SYNC;
        if (isSelfRegister && !instance.isSelfRegisterActive) {
            return "Registration using this strategy instance not enabled";
        }
        return null;
    }

    private async createActiveLogin(
        manager: EntityManager,
        instance: StrategyInstance,
        data: object,
        loginData: UserLoginData,
        supportsSync: boolean,
    ): Promise<ActiveLogin> {
        const activeLogin = new ActiveLogin(instance);
        activeLogin.data = data;
        activeLogin.loginInstanceFor = Promise.resolve(loginData);
        activeLogin.supportsSync = supportsSync;
        return manager.save(activeLogin);
    }

    /**
     * The user links an account that is already known: stores the new credentials in the existing login data.
     * Only here an existing account can (again) be allowed to be used by the sync, if the user asks for it, or no
     * longer be allowed, if the user was asked and does not want it.
     */
    private async linkExistingAccount(
        manager: EntityManager,
        authResult: AuthResult,
        loginData: UserLoginData,
        context: Context,
        instance: StrategyInstance,
        strategy: Strategy,
    ): Promise<ActiveLogin> {
        await this.setLinkingUser(manager, loginData, context, instance);
        // not saved as a whole, as this would also write back what was changed since it was loaded
        const data = { ...loginData.data, ...authResult.dataUserLoginData };
        await manager.update(UserLoginData, { id: loginData.id }, { data });
        loginData.data = data;

        const flowType = context.flow.getType();
        if (flowType == FlowType.REGISTER && strategy.canSync && instance.isSyncActive) {
            await manager.update(
                ActiveLogin,
                { loginInstanceFor: { id: loginData.id }, supportsSync: true },
                { supportsSync: false },
            );
        }
        const supportsSync = strategy.canSync && flowType == FlowType.REGISTER_WITH_SYNC;
        return this.createActiveLogin(manager, instance, authResult.dataActiveLogin, loginData, supportsSync);
    }

    /**
     * Makes the user of a link flow the owner of the login data.
     *
     * @throws {AuthException} If it belongs to somebody else
     */
    private async setLinkingUser(
        manager: EntityManager,
        loginData: UserLoginData,
        context: Context,
        instance: StrategyInstance,
    ) {
        const user = await manager.findOneByOrFail(LoginUser, { id: context.auth.getUserId() });
        if (!(await this.userLoginDataService.claimForUser(loginData.id, user.id, manager))) {
            throw new AuthException(LINKED_TO_OTHER_USER_MESSAGE, instance.id);
        }
        await this.userLoginDataService.completeRegistration(loginData.id, manager);
        loginData.user = Promise.resolve(user);
        loginData.state = LoginState.VALID;
    }

    private async continueExistingRegistration(
        manager: EntityManager,
        authResult: AuthResult,
        loginData: UserLoginData,
        instance: StrategyInstance,
        supportsSync: boolean,
    ): Promise<ActiveLogin> {
        const data = authResult.dataUserLoginData;
        await manager.update(UserLoginData, { id: loginData.id }, { data });
        loginData.data = data;
        return this.createActiveLogin(manager, instance, authResult.dataActiveLogin, loginData, supportsSync);
    }

    private async registerNewUser(
        manager: EntityManager,
        authResult: AuthResult,
        context: Context,
        instance: StrategyInstance,
        supportsSync: boolean,
    ): Promise<ActiveLogin> {
        this.logger.debug("Registering new user with login data", redactSecrets(authResult.dataUserLoginData));
        let loginData = new UserLoginData();
        loginData.data = authResult.dataUserLoginData;
        loginData.state = LoginState.WAITING_FOR_REGISTER;
        loginData.strategyInstance = Promise.resolve(instance);
        loginData = await manager.save(loginData);
        if (context.flow.isLinkFlow()) {
            await this.setLinkingUser(manager, loginData, context, instance);
        }
        return this.createActiveLogin(manager, instance, authResult.dataActiveLogin, loginData, supportsSync);
    }

    /**
     * Logs in, registers or links the account the user authenticated with. In a link flow, the login data belongs to
     * the user afterwards.
     *
     * @returns The new active login
     */
    public async performRequestedAction(
        authResult: AuthResult,
        context: Context,
        instance: StrategyInstance,
        strategy: Strategy,
    ): Promise<ActiveLogin> {
        if (context.flow.getType() != FlowType.LOGIN && !authResult.mayRegister) {
            throw new AuthException("Cannot register", instance.id);
        }
        const match = authResult.accountMatch;
        if (!match) {
            const { manager } = this.userLoginDataService;
            return this.performAction(manager, authResult, authResult.loginData, context, instance, strategy);
        }
        return this.accountLockService.run(instance, match, async (manager) => {
            const loginData = await findExistingLoginData(this.userLoginDataService, instance, match, context, manager);
            if (loginData && authResult.alreadyKnownMessage) {
                throw new AuthException(authResult.alreadyKnownMessage, instance.id);
            }
            return this.performAction(manager, authResult, loginData, context, instance, strategy);
        });
    }

    private async performAction(
        manager: EntityManager,
        authResult: AuthResult,
        loginData: UserLoginData | undefined,
        context: Context,
        instance: StrategyInstance,
        strategy: Strategy,
    ): Promise<ActiveLogin> {
        const flowType = context.flow.getType();
        const wantsToDoImplicitRegister =
            strategy.allowsImplicitSignup && instance.doesImplicitRegister && flowType == FlowType.LOGIN;
        if (loginData) {
            // successfully found login data matching the authentication
            switch (loginData.state) {
                case LoginState.WAITING_FOR_REGISTER:
                    if (context.flow.isLinkFlow()) {
                        return this.linkExistingAccount(manager, authResult, loginData, context, instance, strategy);
                    }
                    if (
                        flowType == FlowType.REGISTER ||
                        flowType == FlowType.REGISTER_WITH_SYNC ||
                        wantsToDoImplicitRegister
                    ) {
                        if (wantsToDoImplicitRegister) {
                            context.flow.setVia("register");
                        }
                        return this.continueExistingRegistration(
                            manager,
                            authResult,
                            loginData,
                            instance,
                            flowType == FlowType.REGISTER_WITH_SYNC,
                        );
                    } else if (flowType == FlowType.LOGIN) {
                        throw new OAuthHttpException(
                            "server_error",
                            "For these credentials a registration process is still running. Complete (or restart) the registration before logging in",
                        );
                    }
                case LoginState.BLOCKED: {
                    const message =
                        "The login to this account using this specific strategy instance was blocked by the administrator.";
                    if (context.flow.isLinkFlow()) {
                        throw new AuthException(message, instance.id);
                    }
                    throw new OAuthHttpException("server_error", message);
                }
                case LoginState.VALID:
                    if (context.flow.isLinkFlow()) {
                        return this.linkExistingAccount(manager, authResult, loginData, context, instance, strategy);
                    }
                    if (flowType != FlowType.LOGIN) {
                        throw new AuthException("This account is already registered. Log in instead.", instance.id);
                    }
                    this.logger.debug("Logging in user");
                    return this.createActiveLogin(manager, instance, authResult.dataActiveLogin, loginData, false);
            }
        } else {
            if (flowType == FlowType.REGISTER || flowType == FlowType.REGISTER_WITH_SYNC || wantsToDoImplicitRegister) {
                if (!authResult.mayRegister) {
                    this.logger.warn("Strategy did not provide existing loginData but it did not allow registering");
                    throw new OAuthHttpException("server_error", "Invalid user credentials.");
                }

                if (wantsToDoImplicitRegister) {
                    // continue with the registration form instead of the login
                    context.flow.setVia("register");
                }
                return this.registerNewUser(
                    manager,
                    authResult,
                    context,
                    instance,
                    flowType == FlowType.REGISTER_WITH_SYNC,
                );
            } else if (flowType == FlowType.LOGIN && !wantsToDoImplicitRegister) {
                throw new AuthException(authResult.noRegisterMessage ?? "Invalid user credentials.", instance.id);
            }
        }
        throw new OAuthHttpException("server_error", "Unknown error during authentication");
    }
}
