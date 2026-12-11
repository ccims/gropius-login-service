import { CreateStrategyInstanceInput } from "../api-login/strategy/dto/create-strategy-instance.dto.js";
import { UpdateStrategyInstanceInput } from "../api-login/strategy/dto/update-strategy-instance.dto.js";
import { StrategyInstance } from "../model/postgres/StrategyInstance.entity.js";
import { UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { StrategiesService } from "../model/services/strategies.service.js";
import { StrategyInstanceService } from "../model/services/strategy-instance.service.js";
import type { AuthResult } from "./AuthResult.js";
import type { Schema } from "jtd";
import { Context } from "../util/Context.js";

export interface StrategyVariable {
    name: string;
    displayName?: string;
    type: "boolean" | "number" | "object" | "string" | "password";
    nullable?: boolean;
}

export interface StrategyUpdateAction {
    name: string;
    displayName: string;
    variables: StrategyVariable[];
}

export interface PerformAuthState {
    // token kind; must be "passport_state"
    kind?: string;

    // session-bound CSRF token
    csrf?: string;

    // flow-bound CSRF token
    flow?: string;
}

export interface PerformAuthResult {
    result: AuthResult | null;
    returnedState: PerformAuthState;
    info: any;
}

/**
 * Base class for all strategies.
 *
 * @param typeName The name of the strategy
 * @param strategyInstanceService The service to use for strategy instances
 * @param strategiesService The service to use for strategies
 * @param canLoginRegister Whether the strategy can be used for login and registration of new users (does not affect registering additional accounts)
 * @param canSync Whether the strategy can be used to sync with external services
 * @param needsRedirectFlow Whether the strategy needs a redirect flow for login
 * @param allowsImplicitSignup Whether the strategy allows implicit signup
 * @param forceSuggestedUsername Whether the strategy forces the use of a suggested username
 * @param needsPasskeyFlow Whether the strategy authenticates with a passkey (WebAuthn) ceremony
 */
export abstract class Strategy {
    constructor(
        public readonly typeName: string,
        protected readonly strategyInstanceService: StrategyInstanceService,
        protected readonly strategiesService: StrategiesService,
        public readonly canLoginRegister: boolean = true,
        public readonly canSync: boolean = false,
        public readonly needsRedirectFlow = false,
        public readonly allowsImplicitSignup = false,
        public readonly forceSuggestedUsername = false,
        public readonly needsPasskeyFlow = false,
    ) {
        strategiesService.addStrategy(typeName, this);
    }

    /**
     * Checks the given config for a instance and extends it (e.g. with default values)
     * of this strategy for validity
     *
     * For strategies that can sync, this checks the existance and format of
     * `imsTemplatedFieldsFilter` in the instance config.
     * This is expected to contain the fields with the values that are expected
     * for an IMS to be considered an ims fot this strategy instance.
     *
     * @param instanceConfig The config object to check for validity
     * @return The instance config in the way as it should be insterted in the instance
     * @throws Any error/exception if the instance config was invalid and no instance may be crated
     */
    protected checkAndExtendInstanceConfig(instanceConfig: object): object {
        if (this.canSync) {
            const imsTemplatedFieldsFilter = instanceConfig["imsTemplatedFieldsFilter"];
            if (!imsTemplatedFieldsFilter) {
                throw new Error(
                    "Instances of strategies that can sync must configure the `imsTemplatedFieldsFilter` " +
                        "on the instance config that sets the expected templated values on the ims",
                );
            }
            if (typeof imsTemplatedFieldsFilter !== "object" || Array.isArray(imsTemplatedFieldsFilter)) {
                throw new Error(
                    "`imsTemplatedFieldsFilter`must be a object/json on the fields " +
                        "and values that are expected on the ims",
                );
            }
            const imsTemplateNames = instanceConfig["imsTemplateNames"];
            if (imsTemplateNames !== undefined && imsTemplateNames !== null) {
                if (
                    !Array.isArray(imsTemplateNames) ||
                    imsTemplateNames.some((name) => typeof name !== "string" || name.trim().length == 0)
                ) {
                    throw new Error("`imsTemplateNames` must be null or a list of non-empty IMS template names");
                }
            }
        }
        return instanceConfig;
    }

    /**
     * JTD schema of the config entries common to all strategies that can sync.
     * Merged into {@link instanceConfigSchema} in {@link toJSON}.
     */
    protected get syncInstanceConfigSchema(): Record<string, Schema> {
        return {
            imsTemplateNames: {
                elements: { type: "string" },
                nullable: true,
                metadata: {
                    description:
                        "Optional: names of the IMS templates an IMS must use to be matched by this instance " +
                        "(in addition to imsTemplatedFieldsFilter). Null/empty: any template.",
                },
            },
        };
    }

    private updateCapabilityFlags(parentValue: boolean, useDefault: boolean, inputValue?: boolean | null): boolean {
        if (inputValue == null || inputValue == undefined) {
            if (useDefault) {
                return parentValue;
            }
        } else if (typeof inputValue == "boolean") {
            return parentValue && inputValue;
        } else {
            throw new Error("Input value must be boolean");
        }
    }

    async createOrUpdateNewInstance(
        input: CreateStrategyInstanceInput | UpdateStrategyInstanceInput,
        instanceToUpdate?: StrategyInstance,
    ): Promise<StrategyInstance> {
        const createNew = instanceToUpdate == undefined;
        if (createNew) {
            const givenType = (input as CreateStrategyInstanceInput)?.type;
            if (!givenType) {
                throw new Error("No strategy type given. 'type' input is required");
            } else if (givenType !== this.typeName) {
                throw new Error("Called createNewInstance on wrong strategy type");
            }
        }
        let resultingInstanceConfig: object;
        if (createNew || input.instanceConfig) {
            resultingInstanceConfig = this.checkAndExtendInstanceConfig(input.instanceConfig || {});
        }
        const instance = createNew ? new StrategyInstance(this.typeName) : instanceToUpdate;
        instance.doesImplicitRegister = this.updateCapabilityFlags(
            this.allowsImplicitSignup && this.canLoginRegister,
            createNew,
            input.doesImplicitRegister,
        );
        instance.isLoginActive = this.updateCapabilityFlags(this.canLoginRegister, createNew, input.isLoginActive);
        instance.isSelfRegisterActive = this.updateCapabilityFlags(
            this.canLoginRegister,
            createNew,
            input.isSelfRegisterActive,
        );
        instance.isSyncActive = this.updateCapabilityFlags(this.canSync, createNew, input.isSyncActive);
        if (createNew || input.name !== undefined) {
            instance.name = input.name ?? null;
        }
        if (createNew || input.instanceConfig) {
            instance.instanceConfig = resultingInstanceConfig ?? {};
        }

        return await this.strategyInstanceService.save(instance);
    }

    async existsInstanceClearName(name: string): Promise<boolean> {
        return (await this.strategyInstanceService.countBy({ name })) > 0;
    }

    async getAllInstances(): Promise<StrategyInstance[]> {
        return this.strategyInstanceService.findBy({ type: this.typeName });
    }

    async getInstanceById(id: string): Promise<StrategyInstance> {
        return this.strategyInstanceService.findOneBy({
            id,
            type: this.typeName,
        });
    }

    get acceptsVariables(): StrategyVariable[] {
        return [];
    }

    get updateActions(): StrategyUpdateAction[] {
        return [];
    }

    get instanceConfigSchema(): Record<string, Schema> {
        return {};
    }

    getSyncDataForLoginData(
        loginData: UserLoginData,
    ): { token: string | null; [key: string]: any } | Promise<{ token: string | null; [key: string]: any }> {
        return { token: null };
    }

    /**
     * Returns the object containing the templated fields and their values that an *IMS* needs to match,
     * in order to be considered tha IMS that is represented by the strategy instance given.
     * Values will be compared field by field with the templated values of the IMS.
     *
     * The fields `id`, `name` and `description` of the returned object will not be compared to the templated values,
     * but instead to the actual fields of the IMS with those respective names.
     *
     * For example: The API-Url must match in order for a GitHub IMS belonging to a GitHub strategy instance
     *
     * Can/Should be overridden by strategies capable of sync.
     * Default implementation returns `imsTemplatedFieldsFilter` of instance config
     *
     * @param instance The strategy instance for which the templated values should be retuned
     * @returns An object which, if it matches the templated fields of an IMS,
     * the given instance is the matching strategy instance for that IMS
     * Null if the strategy does not sync
     */
    getImsTemplatedValuesForStrategyInstance(instance: StrategyInstance): object | null | Promise<object | null> {
        if (this.canSync) {
            return instance.instanceConfig["imsTemplatedFieldsFilter"];
        }
        return null;
    }

    /**
     * Returns IMS templated URL fields that must either be absent on an IMS or equal (after normalization)
     * to the given URL for the IMS to match the given instance,
     * in addition to {@link getImsTemplatedValuesForStrategyInstance}.
     *
     * Used for the API URL (`<type>-api-url`): the default IMS filter only pins the web URL, so without this check
     * an IMS with the real web URL but a foreign API URL would match the instance, and tokens or identities
     * of the instance would be used against the foreign host.
     *
     * Default: no constraint. Overridden by the forge strategies.
     *
     * @param instance The strategy instance
     * @returns Map of IMS templated field name to the URL the instance uses, or null
     */
    getImsUrlConstraintsForStrategyInstance(instance: StrategyInstance): Record<string, string> | null {
        return null;
    }

    /**
     * Returns the names of the IMS templates that an IMS must use in order to be matched by the given instance.
     * Configured via the optional `imsTemplateNames` entry of the instance config.
     *
     * This is a second safety net besides {@link getImsTemplatedValuesForStrategyInstance},
     * which prevents an instance from matching IMSs of a different IMS type.
     *
     * @param instance The strategy instance
     * @returns The list of allowed template names, or null if any template is allowed
     */
    getImsTemplateNamesForStrategyInstance(instance: StrategyInstance): string[] | null {
        if (!this.canSync) {
            return null;
        }
        const names = instance.instanceConfig?.["imsTemplateNames"];
        if (Array.isArray(names) && names.length > 0) {
            return names.filter((name) => typeof name === "string");
        }
        return null;
    }

    /**
     * Returns the object containing the templated fields and their values that an *IMSUser* needs to match,
     * in order to be considered an IMSUser that belongs to the given `loginData`
     * (i.e. the IMS is a login of the user of this login data on the ims of this login data)
     *
     * The fields `id`, `username`, `displayName` and `email` of the returned object
     * will not be compared to the templated values,
     * but instead to the actual fields of the IMSUser with those respective names.
     *
     * For example: The username on GitHub must match the username in the login data.
     *
     * Can/Should/Must be overridden by strategies capable of sync.
     * Default implementation returns the `loginData.data` field unchanged
     *
     * @param loginData The login data for which the templated field values should be returned,
     * representing a login of the user using a strategy instance
     * @param imsUserTemplateFields If known, the names of the templated fields of the IMSUser template of the IMS
     * the values are for (e.g. when creating an IMSUser); strategies whose IMSUsers are identified differently
     * depending on the IMS template use them to choose the fields. `undefined`/`null`: not known.
     * @returns An object which, if it matches the templated fields of an IMSUser,
     * the given loginData is the matching login for that IMSUser
     * Null if the strategy does not sync
     */
    getImsUserTemplatedValuesForLoginData(
        loginData: UserLoginData,
        imsUserTemplateFields?: string[] | null,
    ): object | null | Promise<object | null> {
        if (this.canSync) {
            return loginData.data;
        }
        return null;
    }

    /**
     * All alternative IMSUser templated values (see {@link getImsUserTemplatedValuesForLoginData}) that identify
     * the IMSUsers of the login data; an IMSUser matching any of them belongs to the login data.
     * Used to search IMSUsers on all matching IMSs at once (IMS templates may identify users by different fields).
     *
     * Default: the single object of {@link getImsUserTemplatedValuesForLoginData}.
     *
     * @param loginData The login data
     * @returns The alternatives, null if the strategy does not sync
     */
    async getImsUserTemplatedValueAlternativesForLoginData(loginData: UserLoginData): Promise<object[] | null> {
        const values = await this.getImsUserTemplatedValuesForLoginData(loginData);
        return values ? [values] : null;
    }

    /**
     * Gets a description of the login data, e.g. a username or email.
     *
     * @param loginData The login data for which to get the description
     * @returns A description of the login data
     */
    async getLoginDataDescription(loginData: UserLoginData): Promise<string> {
        return "";
    }

    /**
     * Does the opposite of `getImsUserTemplatedValuesForLoginData`.
     *
     * Returns an object that needs to match the data field of a `LoginData`
     * in order for the IMSUser to be considerd matching the login data.
     *
     * The `imsUserTemplatedFields` should also contain the fields
     * `id`, `username`, `displayName` and `email` directly of the IMSUser
     * in addition to the templated fields and values.
     *
     * For example: Given templated fields of an IMSUser containing its username,
     * this should return the login data object that
     * also matches the user with that username
     *
     * Can/Should/Must be overridden by strategies capable of sync.
     * Default implementation returns the `imsUserTemplatedFields` unchanged
     *
     *
     * @param imsUserTemplatedFields Templated fields and values as well as the fields
     * `id`, `username`, `displayName` and `email` of the IMSUser.
     * @returns An object, that the `.data` field of a login data needs to match,
     * or several alternative objects (a login data matching any of them matches).
     */
    getLoginDataDataForImsUserTemplatedFields(
        imsUserTemplatedFields: object,
    ): object | object[] | null | Promise<object | object[] | null> {
        if (this.canSync) {
            return imsUserTemplatedFields;
        }
        return null;
    }

    /**
     * For a given login data return data that has been retrieved from the authentication source
     * with which to prefill the input fields for the user registration
     *
     * **WARNING**: Does not check wether the returned data is valid or e.g. a username is unique.
     * This is purely a data mapper.
     *
     * @param loginData The login data of the authentication for which to retrieve the data
     * @returns Suggestions for the user data based on the login data. NOT checked!
     */
    getUserDataSuggestion(loginData: UserLoginData): { username?: string; displayName?: string; email?: string } {
        return {};
    }

    /**
     * Returns the instance config of the strategy instance, but with sensitive data censored.
     *
     * **WARNING**: The result of this function WILL be exposed to the user.
     *
     * @param instance The strategy instance for which to get the censored instance config
     * @returns The censored instance config
     */
    getCensoredInstanceConfig(instance: StrategyInstance): object {
        return {};
    }

    /**
     * Handles an action that was triggered by the user.
     * Actions are defined via {@link updateActions}.
     *
     * @param loginData the login data of the user that triggered the action
     * @param name the name of the action
     * @param data the data for the action
     */
    async handleAction(loginData: UserLoginData, name: string, data: Record<string, any>): Promise<void> {
        throw new Error("Action not implemented");
    }

    abstract performAuth(
        strategyInstance: StrategyInstance,
        context: Context | undefined,
        req: any,
        res: any,
    ): Promise<PerformAuthResult>;

    toJSON() {
        return {
            typeName: this.typeName,
            canLoginRegister: this.canLoginRegister,
            canSync: this.canSync,
            needsRedirectFlow: this.needsRedirectFlow,
            needsPasskeyFlow: this.needsPasskeyFlow,
            allowsImplicitSignup: this.allowsImplicitSignup,
            acceptsVariables: this.acceptsVariables,
            instanceConfigSchema: this.canSync
                ? { ...this.instanceConfigSchema, ...this.syncInstanceConfigSchema }
                : this.instanceConfigSchema,
            updateActions: this.updateActions,
        };
    }
}
