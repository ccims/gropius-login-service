import { Injectable, Logger } from "@nestjs/common";
import { graphql } from "../model/graphql/generated/index.js";
import { GraphqlService } from "../model/graphql/graphql.service.js";
import { StrategyInstance } from "../model/postgres/StrategyInstance.entity.js";
import { LoginState, UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { UserLoginDataImsUser } from "../model/postgres/UserLoginDataImsUser.entity.js";
import { UserLoginDataImsUserService } from "../model/services/user-login-data-ims-user.js";
import { UserLoginDataService } from "../model/services/user-login-data.service.js";
import { StrategiesService } from "../model/services/strategies.service.js";
import { Strategy } from "../strategies/Strategy.js";
import { jsonFieldArrayToObject, objectToJsonFieldArray } from "../util/JSONField.js";
import { BackendUserService } from "./backend-user.service.js";
import { deepEqual } from "fast-equals";
import { parse } from "graphql";
import type { TypedDocumentNode } from "@graphql-typed-document-node/core";
import type {
    ImsFilterInput,
    ImsUserFilterInput,
    ImsUserWithDetailFragment,
} from "../model/graphql/generated/graphql.js";
import { imsUrlsMatch } from "../util/forge-urls.js";

/**
 * Fields that are not compared on the templated fields of the ims bust instead on the fields of the ims directly
 */
const imsTemplatedDirectFields = ["id", "name", "description"];

/**
 * Fields that are not compared on the templated fields of the IMSUser,
 * but instead on the fields of the IMSUser directly
 */
const userTemplatedDirectFields = ["id", "username", "displayName", "email"];

const getImsUserDetailsQuery = graphql(`
    query getImsUserDetails($imsUserId: ID!) {
        node(id: $imsUserId) {
            __typename
            ...ImsUserWithDetail
        }
    }
`);

/**
 * Like the generated `getImsUsersByTemplatedFieldValues`, but also loads the templated fields of the IMSs,
 * which are needed for the URL checks ({@link Strategy.getImsUrlConstraintsForStrategyInstance}) that
 * cannot be expressed as an `IMSFilterInput`. Typed by hand, as it is not part of the generated client.
 */
const getImsUsersAndImsFieldsByTemplatedFieldValuesQuery: TypedDocumentNode<
    {
        imss: {
            nodes: {
                id: string;
                templatedFields: { name: string; value?: any }[];
                template?: { imsUserTemplate?: { templateFieldSpecifications?: { name: string }[] } | null } | null;
                users: { nodes: { id: string }[] };
            }[];
        };
    },
    { imsFilterInput: ImsFilterInput; userFilterInput: ImsUserFilterInput }
> = parse(`
    query getImsUsersAndImsFieldsByTemplatedFieldValues(
        $imsFilterInput: IMSFilterInput!
        $userFilterInput: IMSUserFilterInput!
    ) {
        imss(filter: $imsFilterInput) {
            __typename
            nodes {
                __typename
                id
                templatedFields {
                    __typename
                    name
                    value
                }
                template {
                    __typename
                    imsUserTemplate {
                        __typename
                        templateFieldSpecifications {
                            __typename
                            name
                        }
                    }
                }
                users(filter: $userFilterInput) {
                    __typename
                    nodes {
                        __typename
                        id
                    }
                }
            }
        }
    }
`);

/**
 * Returns the IMS with the given id only if the given GropiusUser is in its `syncOthersAllowedBy` set,
 * i.e. the user allowed the sync to use their IMS account for content of other users on this IMS
 * (`CAN_SYNC_OTHERS`, set with `updateSyncPermissions`). Typed by hand, as it is not part of the generated client.
 */
const getImsSyncOthersConsentQuery: TypedDocumentNode<
    { imss: { nodes: { id: string }[] } },
    { imsId: string; gropiusUserId: string }
> = parse(`
    query getImsSyncOthersConsent($imsId: ID!, $gropiusUserId: ID!) {
        imss(filter: { id: { eq: $imsId }, syncOthersAllowedBy: { any: { id: { eq: $gropiusUserId } } } }) {
            __typename
            nodes {
                __typename
                id
            }
        }
    }
`);

/**
 * An IMSUser as loaded from the backend, including its IMS
 */
export type ImsUserWithDetail = ImsUserWithDetailFragment;

/**
 * The backend knows no IMSUser with the requested id (as opposed to the backend not answering).
 */
export class NotAnImsUserError extends Error {
    constructor() {
        super("id is not a ims user id");
        this.name = "NotAnImsUserError";
    }
}

const createNewImsUserInImsMutation = graphql(`
    mutation createNewImsUserInIms($input: CreateIMSUserInput!) {
        createIMSUser(input: $input) {
            __typename
            imsUser {
                __typename
                id
            }
        }
    }
`);

const getBasicImsUserDataQuery = graphql(`
    query getBasicImsUserData($imsUserId: ID!) {
        node(id: $imsUserId) {
            __typename
            id
        }
    }
`);

@Injectable()
export class ImsUserFindingService {
    private readonly logger = new Logger(ImsUserFindingService.name);
    constructor(
        private readonly graphqlService: GraphqlService,
        private readonly strategiesService: StrategiesService,
        private readonly loginDataService: UserLoginDataService,
        private readonly imsUserService: UserLoginDataImsUserService,
        private readonly backendUserService: BackendUserService,
    ) {}

    /**
     * Throws an error with the following message:
     * Text for when an ims user entity is found in the database,
     * which has a different login data than the login data for which the ims user was found
     * using matching of templated values on ims and ims users
     *
     * @param imsUserNeo4jId The neo4j id of the ims user that was found to have a conflice
     * @param loginDataExpectedId The database id of the login data that is currently being processed
     * and for which the given ims user was found
     * @param loginDataActualId The database id of the login data that is already associated with the given ims user
     */
    private generateImsUserWithDifferentLoginDataError(
        imsUserNeo4jId: string,
        loginDataExpectedId: string,
        loginDataActualId: string,
    ): string {
        throw new Error(
            `The filtered resulting ims users included at least one ims user ` +
                `that is already assigned to another login data.\n ` +
                `This very likely means the filters of strategy instances overlap ` +
                `or the filters for users are not properly defined.\n ` +
                `IMSUser id with conflict: ${imsUserNeo4jId}` +
                `, current login data: ${loginDataExpectedId}` +
                `, conflicting loginData: ${loginDataActualId}`,
        );
    }

    /**
     * Checks if the values of the specified fields on the templatedValues match the values of those fields on the node
     * Deletes the keys that were compared from `templatedValue`
     *
     * Can be used directly on e.g. the ims as node to check the description
     * or on the templated fields of the ims to check those
     *
     * Values are compared with deep equality, so object valued filter fields work.
     * Filter values that are `null` or `undefined` are not checked (consistent with the GraphQL filter built in
     * {@link findImsUserIdsForLoginData}); falsy values like `false`, `0` or `""` are checked.
     *
     * @param node The node object containing all values of keys to potentially check
     * @param requiredTemplatedValues The values that the node object must match to pass.
     * All fields to check will be deleted from this object
     * @param fieldsToCheck The names of the fields that should be checked for equivalence
     * on the node object directly instead of on its templated fields.
     * If not given, all keys of `templatedFields` will be matched
     * @returns `true` iff all specified keys that the templatedValues had a value fore matched, `false` else
     */
    private checkFieldsDirectly(node: object, requiredTemplatedValues: object, fieldsToCheck?: string[]): boolean {
        const fields = fieldsToCheck ? fieldsToCheck : Object.keys(requiredTemplatedValues);
        for (const key of fields) {
            const required = requiredTemplatedValues[key];
            if (required !== null && required !== undefined) {
                if (!deepEqual(required, node[key])) {
                    return false;
                }
            }
            delete requiredTemplatedValues[key];
        }
        return true;
    }

    private async checkIfInstanceMatches(
        strategy: Strategy,
        instance: StrategyInstance,
        ims: { template?: { name: string } | null; [key: string]: any },
        imsTemplatedValues: { [key: string]: any },
    ): Promise<boolean> {
        const configuredTemplatedValues = await strategy.getImsTemplatedValuesForStrategyInstance(instance);
        if (configuredTemplatedValues == null || typeof configuredTemplatedValues !== "object") {
            this.logger.error(`Syncing strategy instance ${instance.id} did not provide required templated values`);
            return false;
        }
        // copy, as the fields are deleted while checking
        const requiredTemplatedValues = { ...configuredTemplatedValues };
        if (Object.keys(requiredTemplatedValues).length == 0) {
            this.logger.warn(`Syncing strategy instance ${instance.id} has an empty IMS filter, ignoring it`);
            return false;
        }
        const templateNames = strategy.getImsTemplateNamesForStrategyInstance(instance);
        if (templateNames && (!ims.template?.name || !templateNames.includes(ims.template.name))) {
            return false;
        }
        if (!this.checkFieldsDirectly(ims, requiredTemplatedValues, imsTemplatedDirectFields)) {
            return false;
        }
        if (!this.checkFieldsDirectly(imsTemplatedValues, requiredTemplatedValues)) {
            return false;
        }
        if (!this.checkImsUrls(strategy, instance, imsTemplatedValues)) {
            return false;
        }
        return true;
    }

    /**
     * Checks the URL fields of an IMS (`<type>-api-url`) against the URLs the strategy instance uses,
     * see {@link Strategy.getImsUrlConstraintsForStrategyInstance}. Fails closed if the instance config is broken.
     */
    private checkImsUrls(strategy: Strategy, instance: StrategyInstance, imsTemplatedValues: object): boolean {
        try {
            return imsUrlsMatch(imsTemplatedValues, strategy.getImsUrlConstraintsForStrategyInstance(instance));
        } catch (err: any) {
            this.logger.warn(
                `Could not resolve the URLs of strategy instance ${instance.id}, not matching it: ` +
                    (err?.message ?? err),
            );
            return false;
        }
    }

    /**
     * Checks whether the given strategy instance is responsible for the given IMS
     * (IMS filter, template names and URL constraints).
     *
     * @param instance The strategy instance
     * @param ims The IMS as loaded with {@link loadImsUserDetail}
     * @returns `true` iff the instance matches the IMS
     */
    async doesInstanceMatchIms(instance: StrategyInstance, ims: ImsUserWithDetail["ims"]): Promise<boolean> {
        const strategy = this.strategiesService.getStrategyByName(instance.type);
        if (!strategy?.canSync) {
            return false;
        }
        return this.checkIfInstanceMatches(strategy, instance, ims, jsonFieldArrayToObject(ims.templatedFields));
    }

    /**
     * Checks whether a GropiusUser allowed the sync to write content of other users on an IMS with their
     * IMS account (`CAN_SYNC_OTHERS` / `IMS.syncOthersAllowedBy`).
     *
     * @param imsId The neo4j id of the IMS
     * @param gropiusUserId The neo4j id of the GropiusUser
     * @returns `true` iff the user is in the sync-others consent set of the IMS
     * @throws If the backend cannot answer (callers must fail closed)
     */
    async isSyncOthersAllowedOnIms(imsId: string, gropiusUserId: string): Promise<boolean> {
        const result = await this.graphqlService.request(getImsSyncOthersConsentQuery, { imsId, gropiusUserId });
        const nodes = result?.imss?.nodes;
        if (!Array.isArray(nodes)) {
            throw new Error("Unexpected response of the backend for the sync consent");
        }
        return nodes.some((node) => node?.id === imsId);
    }

    /**
     * Loads an IMSUser with its IMS from the backend.
     *
     * @param imsUserId The neo4j id of the IMSUser
     * @returns The IMSUser
     * @throws {NotAnImsUserError} If the backend knows no IMSUser with this id
     * @throws If the backend cannot be asked
     */
    async loadImsUserDetail(imsUserId: string): Promise<ImsUserWithDetail> {
        const imsUserWithDetail = (await this.graphqlService.request(getImsUserDetailsQuery, { imsUserId })).node;
        if (imsUserWithDetail?.__typename != "IMSUser") {
            throw new NotAnImsUserError();
        }
        return imsUserWithDetail;
    }

    /**
     * Finds all strategy instances (of all strategies that can sync) that match the given IMS.
     *
     * Several instances may match one IMS, e.g. an OAuth instance (`github`) and a token instance (`github-token`)
     * for the same host. Callers have to handle this.
     *
     * @param ims The IMS (direct fields and template)
     * @param imsTemplatedValues The templated field values of the IMS
     * @returns All matching instances with their strategy
     */
    private async getMatchingInstances(
        ims: { template?: { name: string } | null; [key: string]: any },
        imsTemplatedValues: { [key: string]: any },
    ): Promise<{ instance: StrategyInstance; strategy: Strategy }[]> {
        const allSyncStrategies = this.strategiesService.getAllStrategies().filter((s) => s.canSync);

        const matchingInstances: {
            instance: StrategyInstance;
            strategy: Strategy;
        }[] = [];

        await Promise.all(
            allSyncStrategies.map(async (strategy) => {
                const allInstances = await strategy.getAllInstances();
                await Promise.all(
                    allInstances.map(async (instance) => {
                        if (await this.checkIfInstanceMatches(strategy, instance, ims, imsTemplatedValues)) {
                            matchingInstances.push({ instance, strategy });
                        }
                    }),
                );
            }),
        );

        return matchingInstances;
    }

    /**
     * Extracts a subset of fields from the given object,
     * deletes them from the given object and returns them as seperate object
     *
     * @param data The object to extract fields from. This will be modified using `delete`
     * @param fields The names of the fields to remove from the object
     * @returns An object with the extracted fields
     */
    private extractFieldsFromObject(data: object, fields: string[]): { [field: string]: any } {
        const extracted = {};
        for (const key of fields) {
            extracted[key] = data[key];
            delete data[key];
        }
        return extracted;
    }

    /**
     * Converts an object of string keys and values to an object with the same keys
     * where the values are wrapped as a filter for graphql.
     *
     * Example:
     * - Input: `{test: "123", other: "key"}`
     * - Output: `{test: {eq: "123"}, other: {eq: "key"}}`
     *
     * @param data The object for which to wrap the values in (string) filters
     * @returns The filter object
     */
    private transformObjectToFilterObject(data: { [key: string]: string }): {
        [key: string]: { eq: string } | { isNull: true };
    } {
        const filterObject: { [key: string]: { eq: string } | { isNull: true } } = {};
        for (const key in data) {
            if (Object.prototype.hasOwnProperty.call(data, key)) {
                const value = data[key];
                if (value !== null && value !== undefined) {
                    filterObject[key] = { eq: value };
                }
            }
        }
        return filterObject;
    }

    async getMatchingLoginData(
        matchingInstance: StrategyInstance,
        matchingStrategy: Strategy,
        imsUserTemplatedValues: object,
        imsUser: {
            id: string;
            username?: string;
            displayName: string;
            email?: string;
        },
    ): Promise<UserLoginData | null> {
        const requiredLoginDataData = await matchingStrategy.getLoginDataDataForImsUserTemplatedFields({
            ...imsUserTemplatedValues,
            id: imsUser.id,
            username: imsUser.username,
            displayName: imsUser.displayName,
            email: imsUser.email,
        });
        if (!requiredLoginDataData) {
            throw new Error(
                "Strategy did not provide required login data data field for ims user. " +
                    "Make sure, the strategy can sync.",
            );
        }
        // Several alternatives: a login data matching any of them matches (e.g. legacy and current id keys)
        const alternatives = Array.isArray(requiredLoginDataData) ? requiredLoginDataData : [requiredLoginDataData];
        const matchingLoginData: UserLoginData[] = [];
        for (const alternative of alternatives) {
            // An empty object would match every login data of the instance (`data @> '{}'`),
            // e.g. if the IMSUser lacks the id field the strategy matches on.
            const definedEntries = Object.entries(alternative ?? {}).filter(
                ([, value]) => value !== undefined && value !== null,
            );
            if (definedEntries.length == 0) {
                continue;
            }
            const found = await this.loginDataService.findForStrategyWithDataContaining(
                matchingInstance,
                Object.fromEntries(definedEntries),
            );
            for (const loginData of found) {
                if (!matchingLoginData.some((known) => known.id == loginData.id)) {
                    matchingLoginData.push(loginData);
                }
            }
        }

        if (matchingLoginData.length > 1) {
            throw new Error(`More than one (${matchingLoginData.length}) login data matched the ims user given`);
        }
        if (matchingLoginData.length == 0) {
            return null;
        }

        return matchingLoginData[0];
    }

    /**
     * Finds all login data (over all matching strategy instances) that belong to the given IMSUser.
     *
     * @param imsUserId The neo4j id of the IMSUser
     * @param preloaded The IMSUser if already loaded with {@link loadImsUserDetail}
     * @returns The candidates, unordered. Instances for which the lookup failed are skipped (and logged).
     */
    async findLoginDataCandidatesForImsUser(
        imsUserId: string,
        preloaded?: ImsUserWithDetail,
    ): Promise<{ loginData: UserLoginData; instance: StrategyInstance; strategy: Strategy }[]> {
        const imsUserWithDetail = preloaded ?? (await this.loadImsUserDetail(imsUserId));

        const ims = imsUserWithDetail.ims;
        const imsTemplatedValues = jsonFieldArrayToObject(ims.templatedFields);
        const matchingInstances = await this.getMatchingInstances(ims, imsTemplatedValues);
        if (matchingInstances.length == 0) {
            this.logger.debug(`No strategy instance matched the IMS ${ims.id} of IMSUser ${imsUserId}`);
        }

        const candidates: { loginData: UserLoginData; instance: StrategyInstance; strategy: Strategy }[] = [];
        for (const { instance, strategy } of matchingInstances) {
            const imsUserTemplatedValues = jsonFieldArrayToObject(imsUserWithDetail.templatedFields ?? []);
            try {
                const loginData = await this.getMatchingLoginData(
                    instance,
                    strategy,
                    imsUserTemplatedValues,
                    imsUserWithDetail,
                );
                if (loginData) {
                    candidates.push({ loginData, instance, strategy });
                }
            } catch (err: any) {
                this.logger.warn(
                    `Could not determine login data of IMSUser ${imsUserId} for strategy instance ${instance.id}: ${err?.message ?? err}`,
                );
            }
        }
        return candidates;
    }

    /**
     * Ranks login data candidates for an IMSUser: usable (VALID) login data of sync-active instances
     * with a user first. BLOCKED login data are excluded.
     */
    private async rankCandidates<T extends { loginData: UserLoginData; instance: StrategyInstance }>(
        candidates: T[],
    ): Promise<T[]> {
        const scored = await Promise.all(
            candidates
                .filter((candidate) => candidate.loginData.state != LoginState.BLOCKED)
                .map(async (candidate) => {
                    const user = await candidate.loginData.user;
                    const score =
                        (candidate.loginData.state == LoginState.VALID ? 4 : 0) +
                        (candidate.instance.isSyncActive ? 2 : 0) +
                        (user ? 1 : 0);
                    return { candidate, score };
                }),
        );
        return scored.sort((a, b) => b.score - a.score).map((entry) => entry.candidate);
    }

    /**
     * Finds the login data an IMSUser should be linked to.
     *
     * Considers all strategy instances matching the IMS of the IMSUser (e.g. both `github` and `github-token`).
     * If several login data match, they must belong to the same user (else nothing is linked);
     * the best one according to {@link rankCandidates} is chosen.
     *
     * @param imsUserId The neo4j id of the IMSUser
     * @returns The login data or null if none (or no unambiguous one) was found
     */
    async findLoginDataForImsUser(imsUserId: string): Promise<UserLoginData | null> {
        const candidates = await this.rankCandidates(await this.findLoginDataCandidatesForImsUser(imsUserId));
        if (candidates.length == 0) {
            return null;
        }
        const userIds = new Set(
            await Promise.all(candidates.map(async (candidate) => (await candidate.loginData.user)?.id ?? null)),
        );
        userIds.delete(null);
        if (userIds.size > 1) {
            this.logger.warn(
                `IMSUser ${imsUserId} matched login data of ${userIds.size} different users; not linking it`,
            );
            return null;
        }
        return candidates[0].loginData;
    }

    //todo: make more efficient (optimization by aggregating all imsusers created in one sync run)
    async createAndLinkSingleImsUser(imsUserId: string): Promise<UserLoginDataImsUser | null> {
        const existingImsUser = await this.imsUserService.findOneBy({
            neo4jId: imsUserId,
        });
        if (existingImsUser) {
            return existingImsUser;
        }
        const loginData = await this.findLoginDataForImsUser(imsUserId);
        if (loginData === null) {
            this.logger.debug("No login data for given imsUser with id " + imsUserId);
            return null;
        }

        try {
            return await this.imsUserService.manager.transaction(async (entityManager) => {
                let newImsUser = new UserLoginDataImsUser();
                newImsUser.neo4jId = imsUserId;
                newImsUser.loginData = Promise.resolve(loginData);
                newImsUser = await entityManager.save(newImsUser);

                const loginUser = await loginData.user;
                if (loginUser) {
                    await this.backendUserService.linkOneImsUserToGropiusUser(loginUser, newImsUser);
                }
                return newImsUser;
            });
        } catch (err: any) {
            this.logger.warn("Error while linking IMSUser to GropiusUser. Rolling back.", err);
            return null;
        }
    }

    /**
     * Searches for IMSUsers that match the given login data as well as imss that don't have a single matching user
     *
     * Works by searching for IMSs of which the templated fields (and direct values) match the object given by
     * the strategy instance.
     * Then on these IMSs searches for IMSUsers of which the templated fields (and direct values) match the object
     * given by the login data.
     *
     * @param loginData The login data instance to search imsUsers and imss for
     * @returns The ims users that match the given logn data
     * and all imss that have no ims user matching the given login data
     */
    async findImsUserIdsForLoginData(loginData: UserLoginData): Promise<{
        imsUserIds: string[];
        imsIdsWithoutImsUsers: string[];
        imssWithoutImsUsers: { id: string; imsUserTemplateFields: string[] | null }[];
    }> {
        const strategyInstance = await loginData.strategyInstance;
        const strategy = this.strategiesService.getStrategyByName(strategyInstance.type);

        const configuredImsTemplatedValues = await strategy.getImsTemplatedValuesForStrategyInstance(strategyInstance);
        if (!configuredImsTemplatedValues || Object.keys(configuredImsTemplatedValues).length == 0) {
            throw new Error("Strategy instance didn't provide ims templated values. Check can sync");
        }
        // copy, as extractFieldsFromObject modifies the object (which belongs to the instance config)
        const requiredImsTemplatedValues = { ...configuredImsTemplatedValues };
        const directRequiredIms = this.transformObjectToFilterObject(
            this.extractFieldsFromObject(requiredImsTemplatedValues, imsTemplatedDirectFields),
        );
        const templateNames = strategy.getImsTemplateNamesForStrategyInstance(strategyInstance);

        const configuredUserTemplatedFieldAlternatives =
            await strategy.getImsUserTemplatedValueAlternativesForLoginData(loginData);
        if (!configuredUserTemplatedFieldAlternatives || configuredUserTemplatedFieldAlternatives.length == 0) {
            throw new Error("Strategy didn't provide required IMSUser templated values. Check can sync");
        }
        const userFilters: ImsUserFilterInput[] = configuredUserTemplatedFieldAlternatives.map(
            (configuredUserTemplatedFields) => {
                const requiredUserTemplatedFields = Object.fromEntries(
                    Object.entries(configuredUserTemplatedFields).filter(
                        ([, value]) => value !== undefined && value !== null,
                    ),
                );
                const directUserValues = this.extractFieldsFromObject(
                    requiredUserTemplatedFields,
                    userTemplatedDirectFields,
                );
                // If the strategy identifies IMSUsers by (stable) templated id fields, only those (and the id) are
                // used. username/displayName/email can change on the IMS (or are written differently by the sync),
                // which would otherwise lead to duplicate IMSUsers being created.
                const directRequiredUser = this.transformObjectToFilterObject(
                    Object.keys(requiredUserTemplatedFields).length > 0
                        ? { id: directUserValues["id"] }
                        : directUserValues,
                );
                return {
                    ...directRequiredUser,
                    templatedFields: objectToJsonFieldArray(requiredUserTemplatedFields),
                };
            },
        );

        const result = await this.graphqlService.request(getImsUsersAndImsFieldsByTemplatedFieldValuesQuery, {
            imsFilterInput: {
                ...directRequiredIms,
                templatedFields: objectToJsonFieldArray(requiredImsTemplatedValues),
                ...(templateNames ? { template: { name: { in: templateNames } } } : {}),
            },
            userFilterInput: userFilters.length == 1 ? userFilters[0] : { or: userFilters },
        });

        // The API URL of an IMS must not differ from the one of the instance (cannot be expressed as filter)
        const matchingImss = result.imss.nodes.filter((ims) =>
            this.checkImsUrls(strategy, strategyInstance, jsonFieldArrayToObject(ims.templatedFields ?? [])),
        );

        this.logger.debug("Retrieved matching imss and ims users:", matchingImss);
        const imssWithoutImsUsers = matchingImss
            .filter((ims) => ims.users.nodes.length == 0)
            .map((ims) => ({
                id: ims.id,
                imsUserTemplateFields:
                    ims.template?.imsUserTemplate?.templateFieldSpecifications?.map((field) => field.name) ?? null,
            }));
        return {
            imsUserIds: matchingImss.flatMap((ims) => ims.users.nodes.map((user) => user.id)),
            imsIdsWithoutImsUsers: imssWithoutImsUsers.map((ims) => ims.id),
            imssWithoutImsUsers,
        };
    }

    /**
     * Creates an IMSUser for the login data on the given IMS
     *
     * @param loginData The login data
     * @param imsId The neo4j id of the IMS
     * @param imsUserTemplateFields The templated fields of the IMSUser template of the IMS, if known
     * (passed to {@link Strategy.getImsUserTemplatedValuesForLoginData})
     * @returns The neo4j id of the created IMSUser
     */
    async createNewImsUserInBackendForLoginDataAndIms(
        loginData: UserLoginData,
        imsId: string,
        imsUserTemplateFields?: string[] | null,
    ): Promise<string> {
        const strategyInstance = await loginData.strategyInstance;
        const strategy = this.strategiesService.getStrategyByName(strategyInstance.type);
        const templatedFieldValuesForImsUser = {
            ...(await strategy.getImsUserTemplatedValuesForLoginData(loginData, imsUserTemplateFields)),
        };
        const directValues = this.extractFieldsFromObject(templatedFieldValuesForImsUser, userTemplatedDirectFields);
        const templatedValuesAsArray = objectToJsonFieldArray(templatedFieldValuesForImsUser);
        let findPossibleDisplayName = directValues["displayName"] ?? directValues["username"] ?? directValues["email"];
        if (!findPossibleDisplayName) {
            for (const key in templatedFieldValuesForImsUser) {
                if (Object.prototype.hasOwnProperty.call(templatedFieldValuesForImsUser, key)) {
                    const value = templatedFieldValuesForImsUser[key];
                    if (value) {
                        findPossibleDisplayName = String(value);
                        break;
                    }
                }
            }
        }
        const result = await this.graphqlService.request(createNewImsUserInImsMutation, {
            input: {
                ims: imsId,
                username: directValues["username"],
                displayName: findPossibleDisplayName ?? "Unknown username",
                email: directValues["email"],
                templatedFields: templatedValuesAsArray,
            },
        });
        return result.createIMSUser.imsUser.id;
    }

    /**
     * Loads the ims user entities from the database for a given set of backend ids of ims users.
     * Additionally fetches the id of the login data to which the entity belongs.
     *
     * For every given id returns the given id, the ims user entity (if existing)
     * and the login data id (if ims user entity exists).
     * If ims user doesn't exist, just returns the given neo4jid
     * @param imsUserIds The ist of neo4j/backend ids for which to fetch the ims user
     * @returns The list of the ims user entities loaded for the given neo4j id and the id of the login data
     */
    private async getKnownImsUsersForIds(
        imsUserIds: string[],
    ): Promise<{ id: string; imsUser: UserLoginDataImsUser; loginDataId: string }[]> {
        return Promise.all(
            imsUserIds.map(async (id) => {
                const imsUser = await this.imsUserService.findOneBy({
                    neo4jId: id,
                });
                const loginDataId = (await imsUser?.loginData)?.id ?? null;
                return { id, imsUser, loginDataId };
            }),
        );
    }

    /**
     * Creates and saves ims user entities for the given neo4jids
     * and links them to the given login data object.
     *
     * Caller must make sure, that no ims user entity for the given neo4j ids exist yet.
     *
     * @param neo4jImsUserIds The list of neo4j ids for which to create a ims user in the database
     * @param loginData The login data to link with the newly created ims user
     * @returns The list of all the ims user entites crated
     */
    private async createImsUserEntitiesForNeo4jIds(
        neo4jImsUserIds: string[],
        loginData: UserLoginData,
    ): Promise<UserLoginDataImsUser[]> {
        return Promise.all(
            neo4jImsUserIds.map((id) => {
                const user = new UserLoginDataImsUser();
                user.neo4jId = id;
                user.loginData = Promise.resolve(loginData);
                return this.imsUserService.save(user);
            }),
        );
    }

    /**
     * Performs IMSUser search creation and linkage
     *
     * Steps:
     * - Searches all IMSUser instances in the backend that match the given login data.
     * - For IMSs which don't have a single matching IMSUser, creates new IMSUsers in the backend.
     * - For all found and created IMSUsers, finds existing ims user entities in the database
     * - If there is an ims user entity with a **different** login data, fails. Filters are to unprecise
     * - Creates new ims user entities for all found and created IMSUsers that don't have an entity yet
     * - If the login data has a user linked:
     *     For all created ims user entities links the corresponding IMSUser and GropiusUser
     *
     * @param loginData The login data for which to perform ims user search and linking
     * @returns A list of all ims user entitites created as result of the search (not including existing entities)
     */
    async createAndLinkImsUsersForLoginData(loginData: UserLoginData): Promise<UserLoginDataImsUser[]> {
        const { imsUserIds, imssWithoutImsUsers } = await this.findImsUserIdsForLoginData(loginData);

        const listOfKnownImsUsers = await this.getKnownImsUsersForIds(imsUserIds);
        const ownUserId = (await loginData.user)?.id ?? null;
        for (const known of listOfKnownImsUsers) {
            if (!known.imsUser || known.loginDataId == loginData.id) {
                continue;
            }
            // Linked to another login data of the same user (e.g. OAuth and PAT for the same account): fine
            const otherUserId = (await (await known.imsUser.loginData)?.user)?.id ?? null;
            if (ownUserId != null && otherUserId == ownUserId) {
                continue;
            }
            this.generateImsUserWithDifferentLoginDataError(known.imsUser.neo4jId, loginData.id, known.loginDataId);
        }

        const imsUserIdsWithoutEntity = listOfKnownImsUsers.filter((user) => !user.imsUser).map((user) => user.id);
        const backendCreatedImsUserIds = await Promise.all(
            imssWithoutImsUsers.map((ims) =>
                this.createNewImsUserInBackendForLoginDataAndIms(loginData, ims.id, ims.imsUserTemplateFields),
            ),
        );
        const newImsUsers = await this.createImsUserEntitiesForNeo4jIds(
            imsUserIdsWithoutEntity.concat(backendCreatedImsUserIds),
            loginData,
        );

        const loginUser = await loginData.user;
        if (loginUser) {
            await Promise.all(
                newImsUsers.map((imsUser) => this.backendUserService.linkOneImsUserToGropiusUser(loginUser, imsUser)),
            );
        }

        return newImsUsers;
    }

    /**
     * Checks for the existance of a IMSUser with the neo4jid specified in the given UserLoginDataImsUser
     *
     * Meant to check database consistency. For a properly created UserLoginDataImsUser this should always return true
     *
     * @param user The UserLoginDataImsUser to check in the backend
     * @returns `true` iff the UserLoginDataImsUser has a valid associated IMSUser in the backend
     */
    async checkImsUserExists(imsUser: UserLoginDataImsUser): Promise<boolean> {
        const loadedImsUser = await this.graphqlService.request(getBasicImsUserDataQuery, {
            imsUserId: imsUser.neo4jId,
        });
        if (loadedImsUser?.node?.__typename == "IMSUser") {
            return true;
        }
        return false;
    }
}
