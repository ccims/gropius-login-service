// Loads the entities in the order the app does (they import each other; a different order fails)
import "../model/model.module.js";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { inspect } from "node:util";
import { HttpException, Logger } from "@nestjs/common";
import { DataSource, getMetadataArgsStorage, Not } from "typeorm";
import { UpdateActionController } from "../api-internal/update-action.controller.js";
import { BackendUserService } from "../backend-services/backend-user.service.js";
import { ImsUserFindingService } from "../backend-services/ims-user-finding.service.js";
import { LoginDataDeletionService } from "../backend-services/login-data-deletion.service.js";
import { LinkCallbackService } from "../backend-services/x-link-callback.service.js";
import { RegisterCallbackService } from "../backend-services/x-register-callback.service.js";
import { RegisterRedirectService } from "../backend-services/x-register-redirect.service.js";
import { AuthException } from "../errors/AuthException.js";
import { ActiveLogin } from "../model/postgres/ActiveLogin.entity.js";
import { ActiveLoginAccess } from "../model/postgres/ActiveLoginAccess.entity.js";
import { LoginUser } from "../model/postgres/LoginUser.entity.js";
import { StrategyInstance } from "../model/postgres/StrategyInstance.entity.js";
import { LoginState, UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { UserLoginDataImsUser } from "../model/postgres/UserLoginDataImsUser.entity.js";
import { ActiveLoginService } from "../model/services/active-login.service.js";
import { LoginUserService } from "../model/services/login-user.service.js";
import { StrategiesService as StrategiesRepository } from "../model/services/strategies.service.js";
import { StrategyInstanceService } from "../model/services/strategy-instance.service.js";
import { UserLoginDataImsUserService } from "../model/services/user-login-data-ims-user.js";
import { UserLoginDataService } from "../model/services/user-login-data.service.js";
import { Context, FlowKind, FlowState } from "../util/Context.js";
import {
    ENCRYPTED_VALUE_PREFIX,
    LOGIN_DATA_ENCRYPTION_KEY_ENV,
    UnreadableTokenError,
} from "../util/login-data-encryption.js";
import { FlowType } from "./AuthResult.js";
import { GithubTokenStrategyService } from "./github-token/github-token.service.js";
import { GitlabTokenStrategyService } from "./gitlab-token/gitlab-token.service.js";
import { JiraTokenCloudStrategyService } from "./jira-token-cloud/jira-token-cloud.service.js";
import { JiraTokenDatacenterStrategyService } from "./jira-token-datacenter/jira-token-datacenter.service.js";
import { JiraStrategyService } from "./jira/jira.service.js";
import { OAuthSyncTokenService } from "./oauth-sync-token.service.js";
import { AccountLockService } from "./account-lock.service.js";
import { PerformAuthFunctionService } from "./perform-auth-function.service.js";
import { StrategiesService } from "./strategies.service.js";

/**
 * Linking, implicit registration and removal of accounts, with the real entities, foreign keys and transactions
 * (in-memory SQLite) and the real strategies. The IMSs and the Gropius backend are faked.
 */

const ENV = {
    GROPIUS_ENDPOINT: "https://gropius.example.org",
    GROPIUS_FLOW_EXPIRATION_TIME_MS: "600000",
    GROPIUS_ACTIVE_LOGIN_EXPIRATION_TIME_MS: "600000",
    GROPIUS_ACTIVE_LOGIN_MAX_EXPIRATION_TIME_MS: "6000000",
    GROPIUS_PERFORM_IMS_USER_SEARCH_ON: "LOGIN,REG,REG_SYNC",
};
const savedEnv: Record<string, string | undefined> = {};
const previousFetch = globalThis.fetch;

/** IMSUsers of the backend: id -> neo4j id of the linked GropiusUser */
let backendImsUsers: Map<string, string | null>;
let backendDown: boolean;
/** Called for every request to the backend */
let onBackendRequest: (name: string, variables: any) => void;

let dataSource: DataSource;
let loginDataService: UserLoginDataService;
let activeLoginService: ActiveLoginService;
let strategiesRepository: StrategiesRepository;
let strategiesService: StrategiesService;
let linkCallback: LinkCallbackService;
let registerRedirect: RegisterRedirectService;
let registerCallback: RegisterCallbackService;
let updateActions: UpdateActionController;
let users: { alice: LoginUser; bob: LoginUser };

const graphqlService = {
    async request(document: any, variables: any) {
        const name = document.definitions.find((d: any) => d.kind == "OperationDefinition").name.value;
        onBackendRequest(name, variables);
        if (backendDown) {
            throw new Error("connect ECONNREFUSED 10.0.0.5:8081");
        }
        switch (name) {
            case "getImsUsersAndImsFieldsByTemplatedFieldValues":
                return { imss: { nodes: [] } };
            case "getImsUserLink":
                return {
                    node: backendImsUsers.has(variables.imsUserId)
                        ? {
                              __typename: "IMSUser",
                              id: variables.imsUserId,
                              gropiusUser: backendImsUsers.get(variables.imsUserId)
                                  ? { id: backendImsUsers.get(variables.imsUserId) }
                                  : null,
                          }
                        : null,
                };
            case "getImsUserDetails":
                return {
                    node: backendImsUsers.has(variables.imsUserId)
                        ? {
                              __typename: "IMSUser",
                              id: variables.imsUserId,
                              templatedFields: [{ name: "jira_id", value: "JIRAUSER1" }],
                              ims: {
                                  id: "ims",
                                  template: { id: "t", name: "Jira" },
                                  templatedFields: [{ name: "jira-url", value: "https://jira.example.org" }],
                              },
                          }
                        : null,
                };
            case "setImsUserLink":
            case "removeImsUserLink":
                backendImsUsers.set(variables.imsUserId, variables.gropiusUserId ?? null);
                return { updateIMSUser: { imsUser: { id: variables.imsUserId } } };
            case "createNewUser":
                return { createGropiusUser: { gropiusUser: { id: `neo-${variables.input.username}` } } };
            case "checkUserIsAdmin":
                return { node: { __typename: "GropiusUser", id: variables.id, isAdmin: false } };
        }
        throw new Error(`Unexpected query ${name}`);
    },
} as any;

beforeEach(async () => {
    for (const [name, value] of Object.entries(ENV)) {
        savedEnv[name] = process.env[name];
        process.env[name] = value;
    }
    backendImsUsers = new Map();
    backendDown = false;
    onBackendRequest = () => undefined;

    // SQLite has no enum type
    getMetadataArgsStorage().columns.find(
        (column) => column.target === UserLoginData && column.propertyName == "state",
    ).options.type = "simple-enum";
    dataSource = await new DataSource({
        type: "better-sqlite3",
        database: ":memory:",
        synchronize: true,
        entities: [LoginUser, UserLoginData, UserLoginDataImsUser, ActiveLogin, ActiveLoginAccess, StrategyInstance],
    }).initialize();

    loginDataService = new UserLoginDataService(dataSource);
    // `@>` only exists on Postgres
    loginDataService.findForStrategyWithDataContaining = async (instance, data, manager = dataSource.manager) => {
        const all = await manager.findBy(UserLoginData, { strategyInstance: { id: instance.id } });
        return all.filter((loginData) => Object.entries(data).every(([key, value]) => loginData.data[key] === value));
    };
    activeLoginService = new ActiveLoginService(dataSource);
    const userService = new LoginUserService(dataSource);
    const instanceService = new StrategyInstanceService(dataSource);
    const imsUserService = new UserLoginDataImsUserService(dataSource);
    const backendUserService = new BackendUserService(
        graphqlService,
        userService,
        userService,
        activeLoginService,
        loginDataService,
    );
    strategiesRepository = new StrategiesRepository();
    new JiraStrategyService(
        strategiesRepository,
        instanceService,
        {} as any,
        new OAuthSyncTokenService(activeLoginService, dataSource),
    );
    for (const type of [
        GithubTokenStrategyService,
        GitlabTokenStrategyService,
        JiraTokenCloudStrategyService,
        JiraTokenDatacenterStrategyService,
    ]) {
        new type(strategiesRepository, instanceService, loginDataService);
    }
    const imsUserFinding = new ImsUserFindingService(
        graphqlService,
        strategiesRepository,
        loginDataService,
        imsUserService,
        backendUserService,
    );
    strategiesService = new StrategiesService(
        strategiesRepository,
        instanceService,
        new PerformAuthFunctionService(new AccountLockService(dataSource), loginDataService),
        imsUserFinding,
    );
    linkCallback = new LinkCallbackService(userService, backendUserService, activeLoginService);
    registerRedirect = new RegisterRedirectService(userService, strategiesRepository, activeLoginService);
    registerCallback = new RegisterCallbackService(userService, backendUserService, activeLoginService);
    updateActions = new UpdateActionController(
        backendUserService,
        loginDataService,
        strategiesRepository,
        new LoginDataDeletionService(dataSource, imsUserFinding, backendUserService),
    );

    const createUser = (username: string) =>
        userService.save(
            Object.assign(new LoginUser(), { username, neo4jId: `neo-${username}`, revokeTokensBefore: new Date(0) }),
        );
    users = { alice: await createUser("alice"), bob: await createUser("bob") };
});

afterEach(async () => {
    globalThis.fetch = previousFetch;
    for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    }
    await dataSource.destroy();
});

async function createInstance(type: string, config: object, flags: Partial<StrategyInstance> = {}) {
    return strategiesRepository
        .getStrategyByName(type)
        .createOrUpdateNewInstance({ type, name: type, instanceConfig: config, ...flags } as any);
}

const JIRA_OAUTH = { baseUrl: "https://acme.atlassian.net", clientId: "client", clientSecret: "secret" };
const TOKEN_STRATEGIES = {
    "github-token": { config: {}, user: { id: 7, node_id: "n7", login: "bot", name: "Bot" }, other: { id: 8 } },
    "gitlab-token": { config: {}, user: { id: 7, username: "bot", name: "Bot" }, other: { id: 8 } },
    "jira-token-cloud": {
        config: { baseUrl: "https://acme.atlassian.net" },
        user: { accountId: "a:7", displayName: "Bot" },
        other: { accountId: "a:8" },
    },
    "jira-token-datacenter": {
        config: { baseUrl: "https://jira.example.org" },
        user: { key: "JIRAUSER1", name: "bot", displayName: "Bot" },
        other: { key: "JIRAUSER2" },
    },
};

/** A request in a flow. `linkingUser`: link flow of this user, else an OAuth flow without session user */
function request(instance: StrategyInstance, type: FlowType, linkingUser?: LoginUser, body: object = {}): any {
    const req: any = {
        params: { id: instance.id },
        query: {},
        body,
        sessionOptions: {},
        session: {
            isPopulated: true,
            csrf: "csrf",
            consents: [],
            expires_at: Date.now() / 1000 + 600,
            user_id: linkingUser?.id,
        },
    };
    req.context = new Context(req);
    req.context.flow.start(linkingUser ? FlowKind.LINK : FlowKind.OAUTH);
    req.context.flow.setType(type);
    req.context.flow.setVia(type == FlowType.LOGIN ? "login" : "register");
    return req;
}

/** The user comes back from Atlassian as `accountId` (everything after passport is real) */
function atlassianAnswers(accountId: string, accessToken: string) {
    const strategy = strategiesRepository.getStrategyByName("jira") as any;
    strategy.performAuth = (instance: StrategyInstance, context: Context) =>
        new Promise((resolve, reject) =>
            strategy.passportUserCallback(
                instance,
                accessToken,
                `refresh-${accessToken}`,
                { expires_in: 3600 },
                { id: accountId, displayName: "Jira User" },
                (err: any, result: any, info: any) =>
                    err
                        ? reject(err)
                        : resolve({ result, info, returnedState: { csrf: "csrf", flow: context.flow.getId() } }),
            ),
        );
}

async function link(instance: StrategyInstance, user: LoginUser, type: FlowType, body?: object) {
    const req = request(instance, type, user, body);
    const res: any = { redirect: (url: string) => (res.url = url) };
    await strategiesService.use(req, res);
    await linkCallback.use(req, res);
    assert.equal(res.url, "/auth/flow/account");
}

async function onlyLoginData(): Promise<UserLoginData> {
    const all = await loginDataService.find();
    assert.equal(all.length, 1);
    return all[0];
}

function syncToken(loginData: UserLoginData) {
    const oauth = new OAuthSyncTokenService(activeLoginService, dataSource);
    return oauth.getSyncToken(loginData, null);
}

describe("linking an account again (OAuth)", () => {
    let jira: StrategyInstance;
    beforeEach(async () => {
        jira = await createInstance("jira", JIRA_OAUTH);
    });

    it("with sync restores the sync after the authorization was revoked", async () => {
        atlassianAnswers("a:1", "first");
        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        assert.equal(await syncToken(await onlyLoginData()), "first");
        await activeLoginService.update({ supportsSync: true }, { isValid: false });
        assert.equal(await syncToken(await onlyLoginData()), null);

        atlassianAnswers("a:1", "second");
        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        assert.equal(await syncToken(await onlyLoginData()), "second");
    });

    it("with sync allows the sync if the first link was without", async () => {
        atlassianAnswers("a:1", "first");
        await link(jira, users.alice, FlowType.REGISTER);
        assert.equal(await syncToken(await onlyLoginData()), null);
        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        assert.equal(await syncToken(await onlyLoginData()), "first");
    });

    it("without sync does not allow the sync", async () => {
        atlassianAnswers("a:1", "first");
        await link(jira, users.alice, FlowType.REGISTER);
        await link(jira, users.alice, FlowType.REGISTER);
        await link(jira, users.alice, FlowType.LOGIN);
        assert.equal(await activeLoginService.countBy({ supportsSync: true }), 0);
    });

    it("a login or a registration with an existing account never allows the sync", async () => {
        atlassianAnswers("a:1", "first");
        await link(jira, users.alice, FlowType.REGISTER);
        const login = request(jira, FlowType.LOGIN);
        await strategiesService.use(login, {} as any);
        assert.ok(login.context.flow.getActiveLoginId());
        for (const type of [FlowType.REGISTER, FlowType.REGISTER_WITH_SYNC]) {
            await assert.rejects(strategiesService.use(request(jira, type), {} as any), (err: any) => {
                assert.ok(err instanceof AuthException);
                assert.match(err.message, /already registered/);
                return true;
            });
        }
        assert.equal(await activeLoginService.countBy({ supportsSync: true }), 0);
    });

    it("by another user is refused and changes nothing", async () => {
        atlassianAnswers("a:1", "first");
        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        atlassianAnswers("a:1", "second");
        for (const type of [FlowType.REGISTER, FlowType.REGISTER_WITH_SYNC, FlowType.LOGIN]) {
            await assert.rejects(link(jira, users.bob, type), (err: any) => {
                assert.ok(err instanceof AuthException);
                assert.match(err.message, /already linked to another Gropius user/);
                assert.ok(!err.message.includes("alice"));
                return true;
            });
        }
        assert.equal((await (await onlyLoginData()).user).id, users.alice.id);
        assert.equal(await syncToken(await onlyLoginData()), "first");
        assert.equal(await activeLoginService.count(), 1);
    });

    it("by another user works after the first one removed it", async () => {
        await createInstance("jira-token-datacenter", TOKEN_STRATEGIES["jira-token-datacenter"].config);
        atlassianAnswers("a:1", "first");
        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        await loginDataService.save(
            Object.assign(new UserLoginData(), {
                data: { jira_id: "a:2" },
                state: LoginState.VALID,
                user: Promise.resolve(users.alice),
                strategyInstance: Promise.resolve(jira),
            }),
        );
        const [first] = await loginDataService.findForStrategyWithDataContaining(jira, { jira_id: "a:1" });
        await remove(first, users.alice);
        await link(jira, users.bob, FlowType.REGISTER_WITH_SYNC);
        const [second] = await loginDataService.findForStrategyWithDataContaining(jira, { jira_id: "a:1" });
        assert.equal((await second.user).id, users.bob.id);
    });

    it("a blocked account stays blocked", async () => {
        atlassianAnswers("a:1", "first");
        await link(jira, users.alice, FlowType.REGISTER);
        await loginDataService.update({ state: LoginState.VALID }, { state: LoginState.BLOCKED });
        await assert.rejects(link(jira, users.alice, FlowType.REGISTER_WITH_SYNC), /blocked by the administrator/);
        assert.equal(await activeLoginService.count(), 1);
    });

    it("a registration that was started before cannot take over a linked account", async () => {
        atlassianAnswers("a:1", "first");
        const registration = request(jira, FlowType.REGISTER);
        await strategiesService.use(registration, {} as any);
        await link(jira, users.alice, FlowType.REGISTER);
        registration.body = { username: "eve", displayName: "Eve" };
        await assert.rejects(registerCallback.use(registration, {} as any), /already linked/);
        assert.equal((await (await onlyLoginData()).user).id, users.alice.id);
        assert.equal(await dataSource.getRepository(LoginUser).count(), 2);
    });
});

describe("linking an account again (token)", () => {
    for (const [type, { config, user, other }] of Object.entries(TOKEN_STRATEGIES)) {
        const body = (token: string) => ({ token, email: "bot@example.org" });

        it(`${type}: updates the entry instead of adding a second one`, async () => {
            const instance = await createInstance(type, config);
            globalThis.fetch = (async () => Response.json(user)) as any;
            await link(instance, users.alice, FlowType.REGISTER, body("old"));
            const { id } = await onlyLoginData();
            assert.equal(await activeLoginService.countBy({ supportsSync: true }), 0);

            await link(instance, users.alice, FlowType.REGISTER_WITH_SYNC, body("new"));
            const loginData = await onlyLoginData();
            assert.equal(loginData.id, id);
            assert.equal(loginData.data.token, "new");
            assert.equal(await activeLoginService.countBy({ supportsSync: true }), 1);

            await assert.rejects(
                link(instance, users.bob, FlowType.REGISTER_WITH_SYNC, body("bob")),
                /another Gropius/,
            );
            assert.equal((await onlyLoginData()).data.token, "new");

            globalThis.fetch = (async () => Response.json({ ...user, ...other })) as any;
            await link(instance, users.bob, FlowType.REGISTER, body("other"));
            assert.equal(await loginDataService.count(), 2);
        });

        it(`${type}: uses the own entry if there are already several`, async () => {
            const instance = await createInstance(type, config);
            globalThis.fetch = (async () => Response.json(user)) as any;
            await link(instance, users.bob, FlowType.REGISTER, body("bob"));
            const { id: _id, ...bobs } = await onlyLoginData();
            await loginDataService.save(
                Object.assign(new UserLoginData(), {
                    data: { ...bobs.data, token: "alice" },
                    state: LoginState.VALID,
                    user: Promise.resolve(users.alice),
                    strategyInstance: Promise.resolve(instance),
                }),
            );
            await link(instance, users.alice, FlowType.REGISTER_WITH_SYNC, body("alice-new"));
            const tokens = (await loginDataService.find()).map((loginData) => loginData.data.token);
            assert.deepEqual(tokens.sort(), ["alice-new", "bob"]);
        });
    }
});

describe("implicit registration", () => {
    it("leads an unknown account to the registration form", async () => {
        const jira = await createInstance("jira", JIRA_OAUTH, { doesImplicitRegister: true });
        atlassianAnswers("a:1", "first");
        // the second attempt continues the registration that was not completed
        for (let attempt = 0; attempt < 2; attempt++) {
            const req = request(jira, FlowType.LOGIN);
            await strategiesService.use(req, {} as any);
            assert.equal(req.context.flow.viaLogin(), false);
            assert.equal(req.context.flow.viaRegister(), true);
            let url: string;
            await registerRedirect.use(req, { redirect: (target: string) => (url = target) } as any);
            assert.match(url, /^https:\/\/gropius\.example\.org\/auth\/flow\/register\?displayName=Jira\+User$/);
            assert.equal(req.context.flow.getState(), FlowState.REGISTER);
        }
        assert.equal((await onlyLoginData()).state, LoginState.WAITING_FOR_REGISTER);
        assert.equal(await activeLoginService.countBy({ supportsSync: true }), 0);
    });

    it("does not happen for a known account or if it is disabled", async () => {
        const jira = await createInstance("jira", JIRA_OAUTH, { doesImplicitRegister: false });
        atlassianAnswers("a:1", "first");
        await assert.rejects(
            strategiesService.use(request(jira, FlowType.LOGIN), {} as any),
            /Invalid user credentials/,
        );
        await link(jira, users.alice, FlowType.REGISTER);
        jira.doesImplicitRegister = true;
        await dataSource.getRepository(StrategyInstance).save(jira);
        const req = request(jira, FlowType.LOGIN);
        await strategiesService.use(req, {} as any);
        assert.equal(req.context.flow.viaLogin(), true);
    });
});

function remove(loginData: UserLoginData, user: LoginUser) {
    return updateActions.deleteAction(loginData.id, { locals: { state: { loggedInUser: user } } } as any);
}

describe("removing an account", () => {
    let jira: StrategyInstance;
    let token: StrategyInstance;

    beforeEach(async () => {
        jira = await createInstance("jira", JIRA_OAUTH);
        token = await createInstance("jira-token-datacenter", TOKEN_STRATEGIES["jira-token-datacenter"].config);
    });

    async function add(
        instance: StrategyInstance,
        user: LoginUser,
        data: object,
        state = LoginState.VALID,
    ): Promise<UserLoginData> {
        const loginData = await loginDataService.save(
            Object.assign(new UserLoginData(), {
                data,
                state,
                user: Promise.resolve(user),
                strategyInstance: Promise.resolve(instance),
            }),
        );
        const activeLogin = new ActiveLogin(instance);
        activeLogin.supportsSync = true;
        activeLogin.loginInstanceFor = Promise.resolve(loginData);
        await activeLoginService.save(activeLogin);
        await dataSource.getRepository(ActiveLoginAccess).save(new ActiveLoginAccess(activeLogin, loginData.id, 0));
        return loginData;
    }

    async function addImsUser(id: string, loginData: UserLoginData, gropiusUserId: string | null) {
        const imsUser = new UserLoginDataImsUser();
        imsUser.neo4jId = id;
        imsUser.loginData = Promise.resolve(loginData);
        await dataSource.getRepository(UserLoginDataImsUser).save(imsUser);
        backendImsUsers.set(id, gropiusUserId);
    }

    async function counts() {
        return {
            loginData: await loginDataService.count(),
            activeLogins: await activeLoginService.count(),
            accesses: await dataSource.getRepository(ActiveLoginAccess).count(),
            imsUsers: await dataSource.getRepository(UserLoginDataImsUser).count(),
        };
    }

    it("with an IMS user removes everything and unlinks the IMS user", async () => {
        await add(jira, users.alice, { jira_id: "a:1" });
        const removed = await add(token, users.alice, { jira_id: "JIRAUSER1" });
        await addImsUser("ims-user", removed, "neo-alice");
        await addImsUser("ims-user-of-bob", removed, "neo-bob");
        await remove(removed, users.alice);
        assert.deepEqual(await counts(), { loginData: 1, activeLogins: 1, accesses: 1, imsUsers: 0 });
        assert.equal(backendImsUsers.get("ims-user"), null);
        assert.equal(backendImsUsers.get("ims-user-of-bob"), "neo-bob", "linked to somebody else in the meantime");
    });

    it("works if the IMS user no longer exists in the backend", async () => {
        await add(jira, users.alice, { jira_id: "a:1" });
        const removed = await add(token, users.alice, { jira_id: "JIRAUSER1" });
        await addImsUser("ims-user", removed, "neo-alice");
        backendImsUsers.clear();
        await remove(removed, users.alice);
        assert.equal((await counts()).loginData, 1);
        assert.equal(backendImsUsers.size, 0);
    });

    it("keeps the IMS user linked if another account of the user stands for it", async () => {
        await add(jira, users.alice, { jira_id: "a:1" });
        const removed = await add(token, users.alice, { jira_id: "JIRAUSER1" });
        const secondInstance = await createInstance("jira-token-datacenter", { baseUrl: "https://jira.example.org" });
        await add(secondInstance, users.bob, { jira_id: "JIRAUSER1" });
        const kept = await add(secondInstance, users.alice, { jira_id: "JIRAUSER1" });
        loginDataService.findForStrategyWithDataContaining = async (instance) =>
            instance.id == secondInstance.id ? [kept] : [removed];
        await addImsUser("ims-user", removed, "neo-alice");
        await remove(removed, users.alice);
        assert.equal(backendImsUsers.get("ims-user"), "neo-alice");
        const imsUser = await dataSource.getRepository(UserLoginDataImsUser).findOneByOrFail({ neo4jId: "ims-user" });
        assert.equal((await imsUser.loginData).id, kept.id);
    });

    it("changes nothing if the backend cannot be reached, and says so", async () => {
        await add(jira, users.alice, { jira_id: "a:1" });
        const removed = await add(token, users.alice, { jira_id: "JIRAUSER1" });
        await addImsUser("ims-user", removed, "neo-alice");
        const before = await counts();
        backendDown = true;
        await assert.rejects(remove(removed, users.alice), (err: any) => {
            assert.ok(err instanceof HttpException);
            assert.equal(err.getStatus(), 502);
            assert.match(err.message, /not deleted/);
            assert.ok(!err.message.includes("10.0.0.5"));
            return true;
        });
        assert.deepEqual(await counts(), before);
    });

    it("changes nothing if the deletion fails at the end, also not in the backend", async () => {
        await add(jira, users.alice, { jira_id: "a:1" });
        const removed = await add(token, users.alice, { jira_id: "JIRAUSER1" });
        await addImsUser("ims-user", removed, "neo-alice");
        await dataSource.query(`CREATE TABLE "blocker" ("id" varchar REFERENCES "user_login_data"("id"))`);
        await dataSource.query(`INSERT INTO "blocker" VALUES ('${removed.id}')`);
        const before = await counts();
        await assert.rejects(remove(removed, users.alice));
        assert.deepEqual(await counts(), before);
        assert.equal(backendImsUsers.get("ims-user"), "neo-alice");
    });

    it("refuses only the last account that can log in", async () => {
        const login = await add(jira, users.alice, { jira_id: "a:1" });
        const sync = await add(token, users.alice, { jira_id: "JIRAUSER1" });
        await assert.rejects(remove(login, users.alice), /only login-capable/);
        await remove(sync, users.alice);
        await assert.rejects(remove(login, users.alice), /only login-capable/);

        const blocked = await add(jira, users.alice, { jira_id: "a:2" }, LoginState.BLOCKED);
        await assert.rejects(remove(login, users.alice), /only login-capable/);
        await remove(blocked, users.alice);

        await add(jira, users.alice, { jira_id: "a:3" });
        await remove(login, users.alice);
        assert.equal((await counts()).loginData, 1);
    });

    it("refuses other users", async () => {
        const sync = await add(token, users.alice, { jira_id: "JIRAUSER1" });
        await assert.rejects(remove(sync, users.bob), (err: any) => err.getStatus() == 401);
        assert.equal((await counts()).loginData, 1);
    });
});

describe("messages of failed authentications", () => {
    async function failure(instance: StrategyInstance, body: object = {}, query: object = {}): Promise<string> {
        const req = request(instance, FlowType.REGISTER, users.alice, body);
        req.query = query;
        let message: string;
        await assert.rejects(strategiesService.use(req, {} as any), (err: any) => {
            assert.ok(err instanceof AuthException, String(err));
            message = err.message;
            return true;
        });
        return message;
    }

    it("a denied consent is named", async () => {
        const jira = await createInstance("jira", JIRA_OAUTH);
        const strategy = strategiesRepository.getStrategyByName("jira") as any;
        strategy.stateJwtService = {
            sign: () => "state",
            verify: () => ({ kind: "passport_state", csrf: "csrf", flow: currentFlow }),
        };
        let currentFlow: string;
        const performAuth = strategy.performAuth.bind(strategy);
        strategy.performAuth = (instance: any, context: Context, req: any, res: any) => {
            currentFlow = context.flow.getId();
            return performAuth(instance, context, req, res);
        };
        const denied = await failure(jira, {}, { error: "access_denied", state: "state" });
        assert.match(denied, /access was denied/i);
        const described = await failure(
            jira,
            {},
            {
                error: "access_denied",
                error_description: "User did not authorize the request",
                state: "state",
            },
        );
        assert.equal(described, "User did not authorize the request");
    });

    for (const [type, { config, user }] of Object.entries(TOKEN_STRATEGIES)) {
        it(`${type}: tells an invalid token from an IMS that cannot be reached`, async () => {
            const instance = await createInstance(type, config);
            const body = { token: "secret-token", email: "bot@example.org" };
            for (const status of [401, 403]) {
                globalThis.fetch = (async () => new Response("no", { status })) as any;
                assert.equal(await failure(instance, body), "Token invalid");
            }
            const answers = [
                () => new Response("busy", { status: 503 }),
                () => new Response("slow down", { status: 429 }),
                () => new Response("<html>login</html>"),
                () => {
                    throw new TypeError("fetch failed: 10.0.0.5:8080");
                },
            ];
            for (const answer of answers) {
                globalThis.fetch = (async () => answer()) as any;
                const message = await failure(instance, body);
                assert.match(message, /could not be checked/);
                assert.doesNotMatch(message, /secret-token|10\.0\.0\.5|https?:/);
            }
            assert.equal(await loginDataService.count(), 0);

            globalThis.fetch = (async () => Response.json(user)) as any;
            await link(instance, users.alice, FlowType.REGISTER, body);
            globalThis.fetch = (async () => answers[0]()) as any;
            const loginData = await onlyLoginData();
            await assert.rejects(
                strategiesRepository.getStrategyByName(type).handleAction(loginData, "update-token", body),
                (err: any) =>
                    err instanceof HttpException && err.getStatus() == 502 && /could not be/.test(err.message),
            );
        });
    }
});

describe("tokens that cannot be decrypted (encryption key lost or changed)", () => {
    const OLD_KEY = randomBytes(32).toString("base64");
    const NEW_KEY = randomBytes(32).toString("base64");
    let previousKey: string | undefined;
    let logged: string[];

    beforeEach(() => {
        previousKey = process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV];
        process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV] = OLD_KEY;
        logged = [];
        const log = (...args: unknown[]) => logged.push(inspect(args, { depth: 10, showHidden: true }));
        Logger.overrideLogger({ log, error: log, warn: log, debug: log, verbose: log });
    });

    afterEach(() => {
        Logger.overrideLogger(true);
        if (previousKey === undefined) {
            delete process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV];
        } else {
            process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV] = previousKey;
        }
        const all = logged.join("\n");
        assert.ok(!all.includes(ENCRYPTED_VALUE_PREFIX), "ciphertext in the log");
        assert.doesNotMatch(all, /old-secret|new-secret/);
    });

    /** What the database contains, without the transformer */
    async function stored(table: "user_login_data" | "active_login", id: string): Promise<any> {
        const [row] = await dataSource.query(`SELECT json("data") AS "data" FROM "${table}" WHERE "id" = ?`, [id]);
        return JSON.parse(row.data);
    }

    function strategyOf(type: string) {
        return strategiesRepository.getStrategyByName(type);
    }

    for (const [type, { config, user, other }] of Object.entries(TOKEN_STRATEGIES)) {
        const body = (token: string) => ({ token, email: "bot@example.org" });

        describe(type, () => {
            let instance: StrategyInstance;
            let id: string;
            let ciphertext: string;

            beforeEach(async () => {
                instance = await createInstance(type, config);
                globalThis.fetch = (async () => Response.json(user)) as any;
                await link(instance, users.alice, FlowType.REGISTER_WITH_SYNC, body("old-secret"));
                ({ id } = await onlyLoginData());
                ciphertext = (await stored("user_login_data", id)).token;
                assert.ok(ciphertext.startsWith(ENCRYPTED_VALUE_PREFIX));
                process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV] = NEW_KEY;
            });

            it("linking again replaces the token, but not for another user", async () => {
                await assert.rejects(
                    link(instance, users.bob, FlowType.REGISTER_WITH_SYNC, body("new-secret-bob")),
                    /already linked to another Gropius user/,
                );
                assert.equal((await stored("user_login_data", id)).token, ciphertext);
                await link(instance, users.alice, FlowType.REGISTER_WITH_SYNC, body("new-secret"));
                const loginData = await onlyLoginData();
                assert.equal(loginData.id, id);
                assert.equal((await strategyOf(type).getSyncDataForLoginData(loginData)).token, "new-secret");
                assert.notEqual((await stored("user_login_data", id)).token, ciphertext);
            });

            it("update-token replaces the token, only for the same account", async () => {
                const loginData = await onlyLoginData();
                globalThis.fetch = (async () => Response.json({ ...user, ...other })) as any;
                await assert.rejects(strategyOf(type).handleAction(loginData, "update-token", body("new-secret")));
                assert.equal((await stored("user_login_data", id)).token, ciphertext);
                globalThis.fetch = (async () => Response.json(user)) as any;
                await strategyOf(type).handleAction(await onlyLoginData(), "update-token", body("new-secret"));
                const updated = await onlyLoginData();
                assert.equal((await strategyOf(type).getSyncDataForLoginData(updated)).token, "new-secret");
            });

            it("is never handed out and stays stored until it is replaced", async () => {
                const loginData = await onlyLoginData();
                assert.equal((await strategyOf(type).getSyncDataForLoginData(loginData)).token, null);
                loginData.data = { ...loginData.data, displayName: "Renamed" };
                await loginDataService.save(loginData);
                loginData.data = { ...loginData.data, token: null };
                loginData.state = LoginState.BLOCKED;
                await loginDataService.save(loginData);
                const row = await stored("user_login_data", id);
                assert.equal(row.token, ciphertext);
                assert.equal(row.displayName, "Renamed");

                process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV] = OLD_KEY;
                const restored = await onlyLoginData();
                assert.equal((await strategyOf(type).getSyncDataForLoginData(restored)).token, "old-secret");
            });

            it("does not affect other entries, can be removed, and is logged once by id", async () => {
                globalThis.fetch = (async () => Response.json({ ...user, ...other })) as any;
                await link(instance, users.bob, FlowType.REGISTER_WITH_SYNC, body("new-secret-bob"));
                const all = await loginDataService.findBy({ strategyInstance: { id: instance.id } });
                assert.equal(all.length, 2);
                assert.equal((await loginDataService.findBy({ user: { id: users.alice.id } })).length, 1);
                const messages = logged.filter((message) => message.includes(id));
                assert.equal(messages.length, 1);
                assert.match(messages[0], /cannot be decrypted/);

                await remove(
                    all.find((loginData) => loginData.id == id),
                    users.alice,
                );
                assert.notEqual((await onlyLoginData()).id, id);
            });
        });
    }

    it("OAuth: linking again restores the sync, the old active login is skipped and kept", async () => {
        const jira = await createInstance("jira", JIRA_OAUTH);
        atlassianAnswers("a:1", "old-secret");
        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        const [old] = await activeLoginService.find();
        const before = await stored("active_login", old.id);
        assert.ok(before.accessToken.startsWith(ENCRYPTED_VALUE_PREFIX));

        process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV] = NEW_KEY;
        await assert.rejects(syncToken(await onlyLoginData()), UnreadableTokenError);
        await activeLoginService.extendExpiration(await activeLoginService.findOneByOrFail({ id: old.id }));
        assert.deepEqual(await stored("active_login", old.id), before);
        assert.equal((await activeLoginService.findOneByOrFail({ id: old.id })).isValid, true);
        assert.ok(logged.some((message) => message.includes(old.id) && /cannot be decrypted/.test(message)));

        atlassianAnswers("a:1", "new-secret");
        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        assert.equal(await syncToken(await onlyLoginData()), "new-secret");
        // now the reason is another one
        await activeLoginService.update({ id: Not(old.id) }, { isValid: false });
        assert.equal(await syncToken(await onlyLoginData()), null);

        process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV] = OLD_KEY;
        assert.equal(await syncToken(await onlyLoginData()), "old-secret");
    });

    it("OAuth: an unreadable refresh token does not invalidate the active login", async () => {
        const jira = await createInstance("jira", JIRA_OAUTH);
        atlassianAnswers("a:1", "old-secret");
        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        const [login] = await activeLoginService.find();
        const row = await stored("active_login", login.id);
        // a value from before the encryption next to an encrypted one, expired
        const data = { ...row, accessToken: "old-secret", expiresAt: new Date(0).toISOString() };
        await dataSource.query(`UPDATE "active_login" SET "data" = jsonb(?)`, [JSON.stringify(data)]);
        process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV] = NEW_KEY;
        const oauth = new OAuthSyncTokenService(activeLoginService, dataSource);
        await assert.rejects(
            oauth.getSyncToken(await onlyLoginData(), { tokenUrl: "https://x.example" } as any),
            UnreadableTokenError,
        );
        assert.equal((await activeLoginService.findOneByOrFail({ id: login.id })).isValid, true);
        assert.equal((await stored("active_login", login.id)).refreshToken, row.refreshToken);
    });
});

describe("the same account at the same moment", () => {
    async function outcomes(attempts: Promise<unknown>[]) {
        const results = await Promise.allSettled(attempts);
        const failures = results.filter((result) => result.status == "rejected").map((result) => result.reason);
        return { succeeded: results.length - failures.length, failures };
    }

    async function setUp(type: string): Promise<StrategyInstance> {
        if (type == "jira") {
            const instance = await createInstance("jira", JIRA_OAUTH);
            atlassianAnswers("a:1", "token");
            return instance;
        }
        const { config, user } = TOKEN_STRATEGIES[type];
        globalThis.fetch = (async () => Response.json(user)) as any;
        return createInstance(type, config);
    }

    for (const type of [...Object.keys(TOKEN_STRATEGIES), "jira"]) {
        const body = { token: "token", email: "bot@example.org" };

        it(`${type}: linked several times by one user gives one entry`, async () => {
            const instance = await setUp(type);
            const attempts = [1, 2, 3, 4].map(() => link(instance, users.alice, FlowType.REGISTER_WITH_SYNC, body));
            assert.equal((await outcomes(attempts)).succeeded, 4);
            const loginData = await onlyLoginData();
            assert.equal((await loginData.user).id, users.alice.id);
            assert.equal(loginData.state, LoginState.VALID);
        });

        it(`${type}: linked by two users gives one entry with one owner`, async () => {
            const instance = await setUp(type);
            const { succeeded, failures } = await outcomes(
                [users.alice, users.bob].map((user) => link(instance, user, FlowType.REGISTER_WITH_SYNC, body)),
            );
            assert.equal(succeeded, 1);
            assert.ok(failures[0] instanceof AuthException);
            assert.match(failures[0].message, /already linked to another/);
            const loginData = await onlyLoginData();
            assert.ok(await loginData.user);
            // no login of the refused user is left
            assert.equal(await activeLoginService.count(), 1);
        });
    }

    async function startRegistration(jira: StrategyInstance, username: string) {
        const req = request(jira, FlowType.REGISTER);
        await strategiesService.use(req, {} as any);
        req.body = { username, displayName: username };
        return req;
    }

    it("registrations share one entry, and only one of them gets a user", async () => {
        const jira = await setUp("jira");
        const requests = await Promise.all(["eve", "mallory", "trent"].map((name) => startRegistration(jira, name)));
        assert.equal((await onlyLoginData()).state, LoginState.WAITING_FOR_REGISTER);
        const { succeeded, failures } = await outcomes(requests.map((req) => registerCallback.use(req, {} as any)));
        assert.equal(succeeded, 1);
        assert.ok(failures.every((error) => /already linked/.test(error.message)));
        const loginData = await onlyLoginData();
        assert.equal(loginData.state, LoginState.VALID);
        const all = await dataSource.getRepository(LoginUser).find();
        assert.equal(all.length, 3, "alice, bob and one new user");
        const owner = await loginData.user;
        assert.equal(owner.neo4jId, `neo-${owner.username}`);
        assert.ok(["eve", "mallory", "trent"].includes(owner.username));
    });

    it("a registration and a link give one owner", async () => {
        const jira = await setUp("jira");
        const created: string[] = [];
        onBackendRequest = (name, { input }) => name == "createNewUser" && created.push(input.username);
        const req = await startRegistration(jira, "eve");
        const { succeeded, failures } = await outcomes([
            registerCallback.use(req, {} as any),
            link(jira, users.alice, FlowType.REGISTER),
        ]);
        assert.equal(succeeded, 1);
        assert.match(failures[0].message, /already linked/);
        const owner = await (await onlyLoginData()).user;
        assert.deepEqual(created, owner.id == users.alice.id ? [] : ["eve"]);
    });

    it("uses the entry of the user, or a valid one, if earlier versions added several", async () => {
        const jira = await setUp("jira");
        const add = (state: LoginState, user: LoginUser | null) =>
            loginDataService.save(
                Object.assign(new UserLoginData(), {
                    data: { jira_id: "a:1" },
                    state,
                    user: Promise.resolve(user),
                    strategyInstance: Promise.resolve(jira),
                }),
            );
        const usedBy = async (req: any) => {
            const id = req.context.flow.getActiveLoginId();
            return (await (await activeLoginService.findOneByOrFail({ id })).loginInstanceFor).id;
        };
        await add(LoginState.WAITING_FOR_REGISTER, null);
        const own = await add(LoginState.VALID, users.alice);
        const login = request(jira, FlowType.LOGIN);
        await strategiesService.use(login, {} as any);
        assert.equal(await usedBy(login), own.id);

        const others = await add(LoginState.VALID, users.bob);
        for (const [user, expected] of [
            [users.alice, own],
            [users.bob, others],
        ] as const) {
            const linking = request(jira, FlowType.REGISTER, user);
            await strategiesService.use(linking, {} as any);
            assert.equal(await usedBy(linking), expected.id);
        }
        await assert.rejects(strategiesService.use(request(jira, FlowType.LOGIN), {} as any), /several Gropius users/);
        assert.equal(await loginDataService.count(), 3);
    });

    it("holds an advisory lock in the transaction on Postgres, one per account", async () => {
        const log: string[] = [];
        const lock = new AccountLockService({
            options: { type: "postgres" },
            transaction: async (action: any) => {
                log.push("begin");
                await action({ query: async (sql: string, [key]: string[]) => log.push(`${sql} ${key}`) });
                await new Promise((resolve) => setImmediate(resolve));
                log.push("commit");
            },
        } as any);
        const run = (id: string, jira_id: string) => lock.run({ id } as any, { jira_id }, async () => log.push("run"));
        await Promise.all([run("i", "a"), run("i", "a")]);
        const query = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0)) ["i",{"jira_id":"a"}]';
        const single = ["begin", query, "run", "commit"];
        assert.deepEqual(log, [...single, ...single]);

        log.length = 0;
        await Promise.all([run("i", "a"), run("i", "b"), run("j", "a")]);
        assert.ok(log.lastIndexOf("begin") < log.indexOf("commit"), "other accounts do not wait");
        assert.equal(new Set(log.filter((entry) => entry.startsWith("SELECT"))).size, 3);
    });

    it("a registration that fails in the backend can be repeated", async () => {
        const jira = await setUp("jira");
        const req = await startRegistration(jira, "eve");
        backendDown = true;
        await assert.rejects(registerCallback.use(req, {} as any));
        assert.equal(await dataSource.getRepository(LoginUser).count(), 2);
        const waiting = await onlyLoginData();
        assert.equal(waiting.state, LoginState.WAITING_FOR_REGISTER);
        assert.equal(await waiting.user, null);
        backendDown = false;
        await registerCallback.use(req, {} as any);
        assert.equal((await (await onlyLoginData()).user).username, "eve");
    });
});

describe("linking again without sync", () => {
    it("takes back the permission for the sync, a login does not", async () => {
        const jira = await createInstance("jira", JIRA_OAUTH);
        atlassianAnswers("a:2", "other");
        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        const other = await onlyLoginData();
        atlassianAnswers("a:1", "first");
        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        const [linked] = await loginDataService.findForStrategyWithDataContaining(jira, { jira_id: "a:1" });
        await strategiesService.use(request(jira, FlowType.LOGIN), {} as any);
        assert.equal(await syncToken(linked), "first");

        await assert.rejects(link(jira, users.bob, FlowType.REGISTER));
        assert.equal(await syncToken(linked), "first", "another user changes nothing");

        await link(jira, users.alice, FlowType.REGISTER);
        assert.equal(await syncToken(linked), null);
        assert.equal(await syncToken(other), "other");
        assert.equal(await activeLoginService.countBy({ isValid: true }), 4, "the logins stay valid");

        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        assert.equal(await syncToken(linked), "first");
    });

    it("is not undone by a request that loaded the login before", async () => {
        const jira = await createInstance("jira", JIRA_OAUTH);
        atlassianAnswers("a:1", "first");
        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        const [login] = await activeLoginService.find();
        await link(jira, users.alice, FlowType.REGISTER);
        await activeLoginService.extendExpiration(login);
        assert.equal(await syncToken(await onlyLoginData()), null);
    });

    it("does not take it back if the user was not asked, as the instance does not sync", async () => {
        const jira = await createInstance("jira", JIRA_OAUTH);
        atlassianAnswers("a:1", "first");
        await link(jira, users.alice, FlowType.REGISTER_WITH_SYNC);
        jira.isSyncActive = false;
        await dataSource.getRepository(StrategyInstance).save(jira);
        await link(jira, users.alice, FlowType.REGISTER);
        assert.equal(await syncToken(await onlyLoginData()), "first");
    });
});

describe("a Jira instance from before the Jira rework (root-url)", () => {
    for (const type of ["jira-token-cloud", "jira-token-datacenter"]) {
        it(`${type}: says what to configure`, async () => {
            const instance = new StrategyInstance(type);
            Object.assign(instance, {
                name: "old",
                isLoginActive: false,
                isSelfRegisterActive: false,
                isSyncActive: true,
                doesImplicitRegister: false,
                instanceConfig: { imsTemplatedFieldsFilter: { "root-url": "https://jira.example.org" } },
            });
            await dataSource.getRepository(StrategyInstance).save(instance);
            globalThis.fetch = (async () => assert.fail("must not be requested")) as any;
            const body = { token: "secret-token", email: "bot@example.org" };
            const isConfigMessage = (err: any) => {
                assert.match(err.message, /administrator has to set baseUrl/);
                assert.doesNotMatch(err.message, /cannot be reached|secret-token/);
                return true;
            };
            await assert.rejects(link(instance, users.alice, FlowType.REGISTER, body), (err: any) => {
                assert.ok(err instanceof AuthException);
                return isConfigMessage(err);
            });
            const loginData = Object.assign(new UserLoginData(), {
                data: { jira_id: "a" },
                strategyInstance: Promise.resolve(instance),
            });
            await assert.rejects(
                strategiesRepository.getStrategyByName(type).handleAction(loginData, "update-token", body),
                (err: any) => err instanceof HttpException && isConfigMessage(err),
            );
        });
    }
});
