import { HttpException, HttpStatus, Injectable, Logger } from "@nestjs/common";
import { graphql } from "../model/graphql/generated/index.js";
import { GraphqlService } from "../model/graphql/graphql.service.js";
import { ActiveLogin } from "../model/postgres/ActiveLogin.entity.js";
import { LoginUser } from "../model/postgres/LoginUser.entity.js";
import { UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { UserLoginDataImsUser } from "../model/postgres/UserLoginDataImsUser.entity.js";
import { ActiveLoginService } from "../model/services/active-login.service.js";
import { LoginUserService } from "../model/services/login-user.service.js";
import { UserLoginDataService } from "../model/services/user-login-data.service.js";
import { AuthException } from "../errors/AuthException.js";
import { parse } from "graphql";
import type { TypedDocumentNode } from "@graphql-typed-document-node/core";

export interface CreateUserInput {
    username: string;
    displayName: string;
    email?: string;
}

const checkUserIsAdminQuery = graphql(`
    query checkUserIsAdmin($id: ID!) {
        node(id: $id) {
            __typename
            ... on GropiusUser {
                __typename
                id
                isAdmin
            }
        }
    }
`);

const getBasicGropiusUserDataQuery = graphql(`
    query getBasicGropiusUserData($id: ID!) {
        node(id: $id) {
            ...UserData
        }
    }
`);

const getAllGropiusUsersQuery = graphql(`
    query getAllGropiusUsers {
        gropiusUserIds
    }
`);

const createNewUserMutation = graphql(`
    mutation createNewUser($input: CreateGropiusUserInput!) {
        createGropiusUser(input: $input) {
            gropiusUser {
                ...UserData
            }
        }
    }
`);

const setImsUserLinkMutation = graphql(`
    mutation setImsUserLink($gropiusUserId: ID!, $imsUserId: ID!) {
        updateIMSUser(input: { id: $imsUserId, gropiusUser: $gropiusUserId }) {
            __typename
            imsUser {
                __typename
                id
            }
        }
    }
`);

/**
 * The GropiusUser an IMSUser is linked to. Typed by hand, as it is not part of the generated client.
 */
const getImsUserLinkQuery: TypedDocumentNode<
    { node: { __typename: string; gropiusUser?: { id: string } | null } | null },
    { imsUserId: string }
> = parse(`
    query getImsUserLink($imsUserId: ID!) {
        node(id: $imsUserId) {
            __typename
            ... on IMSUser {
                id
                gropiusUser {
                    __typename
                    id
                }
            }
        }
    }
`);

/**
 * Removes the link of an IMSUser to its GropiusUser. Typed by hand, as it is not part of the generated client.
 */
const removeImsUserLinkMutation: TypedDocumentNode<
    { updateIMSUser: { imsUser: { id: string } } },
    { imsUserId: string }
> = parse(`
    mutation removeImsUserLink($imsUserId: ID!) {
        updateIMSUser(input: { id: $imsUserId, gropiusUser: null }) {
            __typename
            imsUser {
                __typename
                id
            }
        }
    }
`);

/**
 * Shown to a user who links an account that belongs to somebody else. Does not say to whom.
 */
export const LINKED_TO_OTHER_USER_MESSAGE =
    "This account is already linked to another Gropius user. Remove it there before linking it here.";

/**
 * Shown to a user who registers with an account that was linked or registered in the meantime.
 */
export const ALREADY_REGISTERED_MESSAGE = "This account is already linked to a Gropius user. Log in instead.";

@Injectable()
export class BackendUserService {
    private readonly logger = new Logger(BackendUserService.name);
    constructor(
        private readonly graphqlService: GraphqlService,
        private readonly loginUserService: LoginUserService,
        private readonly userService: LoginUserService,
        private readonly activeLoginService: ActiveLoginService,
        private readonly userLoginDataService: UserLoginDataService,
    ) {}

    /**
     * Checks if the user may access admin actions.
     *
     * Calls the backend API to retrieve the information.
     *
     * Potential optimation if performance is a problem: Cache admin state for one login session (activeLogin)
     *
     * @param user The user for which to check admin permissions
     * @returns `true` if the user is allowed to access admin actions, `false` if not
     */
    async checkIsUserAdmin(user: LoginUser): Promise<boolean> {
        if (!user.neo4jId) {
            throw new Error("User without neo4jId: " + user.id);
        }
        const loadedUser = await this.graphqlService.request(checkUserIsAdminQuery, { id: user.neo4jId });
        if (!loadedUser?.node) {
            throw new Error(`Backend did not know neo4jid ${user.neo4jId} that it previously returned`);
        }
        if (loadedUser?.node?.__typename == "GropiusUser") {
            if (loadedUser.node.isAdmin === true) {
                return true;
            }
        }
        return false;
    }

    /**
     * Checks for the existance of a GropiusUser with the neo4jid specified in the given LoginUser
     *
     * Meant to check database consistency. For a properly created LoginUser this should always return true
     *
     * @param user The LoginUser to check in the backend
     * @returns `true` iff the LoginUser has a valid associated GropiusUser in the backend
     */
    async checkUserExists(user: LoginUser): Promise<boolean> {
        if (!user.neo4jId) {
            throw new Error("User without neo4jId: " + user.id);
        }
        const loadedUser = await this.graphqlService.request(getBasicGropiusUserDataQuery, { id: user.neo4jId });
        if (loadedUser?.node?.__typename == "GropiusUser") {
            return true;
        }
        return false;
    }

    /**
     * Fetches all backend ids of all existing GropiusUsers in the backend
     */
    async getAllGropiusUsersInBackend(): Promise<string[]> {
        const ids = (await this.graphqlService.request(getAllGropiusUsersQuery))?.gropiusUserIds;
        if (!ids) {
            throw new Error("Could not fetch gropius user ids from backend");
        }
        return ids;
    }

    /**
     * Creates a user in the login service and in the backend
     *
     * @param input The data of the user
     * @param isAdmin Whether the user is an admin
     * @param loginData The login data the user registers with. The user becomes its owner before anything is created
     *     in the backend, so that of several simultaneous registrations only one creates a user
     * @returns The created user
     */
    async createNewUser(input: CreateUserInput, isAdmin: boolean, loginData?: UserLoginData): Promise<LoginUser> {
        let loginUser = new LoginUser();
        loginUser.username = input.username;
        loginUser.revokeTokensBefore = new Date();
        loginUser = await this.loginUserService.save(loginUser);
        if (loginData && !(await this.userLoginDataService.claimForUser(loginData.id, loginUser.id))) {
            await this.loginUserService.remove(loginUser);
            throw new HttpException(ALREADY_REGISTERED_MESSAGE, HttpStatus.BAD_REQUEST);
        }
        try {
            const backendUser = await this.graphqlService.request(createNewUserMutation, {
                input: {
                    username: input.username,
                    displayName: input.displayName,
                    email: input.email,
                    isAdmin,
                },
            });
            if (!backendUser.createGropiusUser.gropiusUser.id) {
                throw new Error("No Id returned on mutation; Assuming error");
            }
            loginUser.neo4jId = backendUser.createGropiusUser.gropiusUser.id;
            loginUser = await this.loginUserService.save(loginUser);
        } catch (err: any) {
            this.logger.error("Error during user creation in backend. Rolling back created user");
            if (loginData) {
                await this.userLoginDataService.update(
                    { id: loginData.id, user: { id: loginUser.id } },
                    { user: null },
                );
            }
            await this.loginUserService.remove(loginUser);
            throw err;
        }
        return loginUser;
    }

    /**
     * Fetches the user date (username, ...) of the user fron the backend and creates a LoginUser for it
     *
     * Meant to be used in case of database inconsistency as usually both users should be created simultaneously
     *
     * @param neo4jId The bakcend neo4j id of the GropiusUser to create a LoginUser for
     * @returns The created LoginUser instance
     */
    async createLoginUserForExistingBackendUser(neo4jId: string): Promise<LoginUser> {
        try {
            const backendUser = await this.graphqlService.request(getBasicGropiusUserDataQuery, { id: neo4jId });
            if (backendUser?.node?.__typename !== "GropiusUser") {
                throw new Error(
                    `When asking for GropiusUser ${neo4jId}, a ${backendUser?.node?.__typename} was returned`,
                );
            }
            let loginUser = new LoginUser();
            loginUser.username = backendUser.node.username;
            loginUser.revokeTokensBefore = new Date();
            loginUser.neo4jId = backendUser.node.id;
            loginUser = await this.loginUserService.save(loginUser);
            return loginUser;
        } catch (err: any) {
            throw err;
        }
    }

    async linkOneImsUserToGropiusUser(loginUser: LoginUser, imsUser: UserLoginDataImsUser) {
        if (!loginUser.neo4jId) {
            throw new Error("User without neo4jId: " + loginUser.id);
        }
        const gropiusUserId = loginUser.neo4jId;
        if (!gropiusUserId) {
            throw new Error("Login user has no Gropius user associated");
        }
        const linkResult = await this.graphqlService.request(setImsUserLinkMutation, {
            gropiusUserId,
            imsUserId: imsUser.neo4jId,
        });
    }

    /**
     * @param imsUserId The neo4j id of an IMSUser
     * @returns The neo4j id of the GropiusUser it is linked to, null if there is none or the IMSUser does not exist
     */
    async getGropiusUserIdOfImsUser(imsUserId: string): Promise<string | null> {
        const { node } = await this.graphqlService.request(getImsUserLinkQuery, { imsUserId });
        return node?.gropiusUser?.id ?? null;
    }

    /**
     * Removes the link of an IMSUser to its GropiusUser
     *
     * @param imsUserId The neo4j id of the IMSUser
     */
    async unlinkImsUser(imsUserId: string): Promise<void> {
        await this.graphqlService.request(removeImsUserLinkMutation, { imsUserId });
    }

    async linkAllImsUsersToGropiusUser(loginUser: LoginUser, loginData: UserLoginData) {
        if (!loginUser.neo4jId) {
            throw new Error("User without neo4jId: " + loginUser.id);
        }
        const gropiusUserId = loginUser.neo4jId;
        if (!gropiusUserId) {
            throw new Error("Login user has no Gropius user associated");
        }
        const imsUsers = await loginData.imsUsers;
        const linkResults = await Promise.allSettled(
            imsUsers.map((user) =>
                this.graphqlService.request(setImsUserLinkMutation, {
                    gropiusUserId,
                    imsUserId: user.neo4jId,
                }),
            ),
        );
        const failedLinks = linkResults.filter(
            (result) =>
                result.status == "rejected" || (result.status == "fulfilled" && !result.value.updateIMSUser.imsUser.id),
        );
        if (failedLinks.length > 0) {
            this.logger.warn("Failures during linking ims user and Gropius user:", failedLinks);
        }
    }

    /**
     * Helper function performing tha actual linking of login data with user.
     *
     * @throws {AuthException} If the login data belongs to another user
     */
    public async linkAccountToUser(
        userToLinkTo: LoginUser,
        loginData: UserLoginData,
    ): Promise<{ loggedInUser: LoginUser; loginData: UserLoginData }> {
        if (!(await this.userLoginDataService.claimForUser(loginData.id, userToLinkTo.id))) {
            throw new AuthException(LINKED_TO_OTHER_USER_MESSAGE, (await loginData.strategyInstance).id);
        }
        await this.userLoginDataService.completeRegistration(loginData.id);

        loginData = await this.userLoginDataService.findOneByOrFail({ id: loginData.id });
        userToLinkTo = await this.userService.findOneBy({
            id: userToLinkTo.id,
        });

        await this.linkAllImsUsersToGropiusUser(userToLinkTo, loginData);
        return { loggedInUser: userToLinkTo, loginData };
    }
}
