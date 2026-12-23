// Loads the entities in the order the app does (they import each other; a different order fails)
import "../../model/model.module.js";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ImsUserFindingService } from "../../backend-services/ims-user-finding.service.js";
import { StrategyInstance } from "../../model/postgres/StrategyInstance.entity.js";
import { StrategiesService } from "../../model/services/strategies.service.js";
import {
    ENCRYPTED_VALUE_PREFIX,
    LOGIN_DATA_ENCRYPTION_KEY_ENV,
    loginDataEncryptionTransformer,
} from "../../util/login-data-encryption.js";
import { JiraTokenCloudStrategyService } from "../jira-token-cloud/jira-token-cloud.service.js";
import { JiraTokenDatacenterStrategyService } from "../jira-token-datacenter/jira-token-datacenter.service.js";
import { OAuthSyncTokenService } from "../oauth-sync-token.service.js";
import type { Strategy } from "../Strategy.js";
import { TokenCheckError } from "../token-check.js";
import { JiraStrategyService } from "./jira.service.js";

/**
 * The three Jira strategies: URL normalization, IMS matching, token validation, the token results of the sync API
 * (contract with the Kotlin side) and the OAuth refresh. Atlassian/Jira and the database are faked.
 */

const CLOUD = "https://acme.atlassian.net";
const DATACENTER = "https://jira.example.org/jira";
const TYPES = ["jira", "jira-token-cloud", "jira-token-datacenter"];

const previousFetch = globalThis.fetch;
const savedEnv = Object.fromEntries(
    [LOGIN_DATA_ENCRYPTION_KEY_ENV, "GROPIUS_ENDPOINT"].map((name) => [name, process.env[name]]),
);

let strategiesService: StrategiesService;
let savedLoginData: any[];
/** Rows of the active login table, stored like in the database (`data` transformed) */
let activeLogins: Map<string, any>;
let findLoginDataQueries: any[];
let foundLoginData: any[];

beforeEach(() => {
    process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV] = randomBytes(32).toString("base64");
    process.env.GROPIUS_ENDPOINT = "https://gropius.example.org";
    savedLoginData = [];
    activeLogins = new Map();
    findLoginDataQueries = [];
    foundLoginData = [];
    strategiesService = new StrategiesService();
    const loginDataService = {
        save: async (loginData: any) => {
            // completes later, so that a missing await is noticed
            await new Promise((resolve) => setImmediate(resolve));
            savedLoginData.push(loginData);
        },
        findForStrategyWithDataContaining: async (_instance: any, data: any) => {
            findLoginDataQueries.push(data);
            return foundLoginData;
        },
    } as any;
    const load = (row: any) => ({ ...row, data: loginDataEncryptionTransformer.from(row.data) });
    const save = async (login: any) => {
        activeLogins.set(login.id, { ...login, data: loginDataEncryptionTransformer.to(login.data) });
        return login;
    };
    const activeLoginService = {
        findValidForLoginDataSortedByExpiration: async () =>
            [...activeLogins.values()].filter((row) => row.isValid).map(load),
        findOne: async () =>
            [...activeLogins.values()].map(load).sort((a, b) => b.created.getTime() - a.created.getTime())[0],
        save,
    } as any;
    const repository = { findOne: async ({ where }) => load(activeLogins.get(where.id)), save };
    const dataSource = {
        options: { type: "better-sqlite3" },
        transaction: async (fn: any) => fn({ getRepository: () => repository }),
    } as any;
    new JiraStrategyService(
        strategiesService,
        {} as any,
        loginDataService,
        {} as any,
        new OAuthSyncTokenService(activeLoginService, dataSource),
    );
    new JiraTokenCloudStrategyService(strategiesService, {} as any, loginDataService);
    new JiraTokenDatacenterStrategyService(strategiesService, {} as any, loginDataService);
});

afterEach(() => {
    globalThis.fetch = previousFetch;
    for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    }
});

function strategy(type: string): Strategy {
    return strategiesService.getStrategyByName(type);
}

function instance(type: string, config: object): StrategyInstance {
    const result = new StrategyInstance(type);
    result.id = `inst-${type}`;
    result.instanceConfig = (strategy(type) as any).checkAndExtendInstanceConfig(structuredClone(config));
    return result;
}

function withJiraUrl(url: string): object {
    return { imsTemplatedFieldsFilter: { "jira-url": url } };
}

function loginDataOf(inst: StrategyInstance, data: object): any {
    return { id: "ld", data, strategyInstance: Promise.resolve(inst) };
}

describe("Jira strategies: instance config", () => {
    for (const type of TYPES) {
        it(`${type}: normalizes jira-url and keeps the context path`, () => {
            const config: any = instance(type, withJiraUrl(` ${DATACENTER}// `)).instanceConfig;
            assert.equal(config.imsTemplatedFieldsFilter["jira-url"], DATACENTER);
            assert.equal(config.baseUrl, DATACENTER);
        });

        it(`${type}: baseUrl alone defines the filter`, () => {
            const config: any = instance(type, { baseUrl: `${CLOUD}/` }).instanceConfig;
            assert.deepEqual(config.imsTemplatedFieldsFilter, { "jira-url": CLOUD });
        });

        it(`${type}: rejects missing, invalid and contradicting URLs`, () => {
            for (const config of [
                {},
                { imsTemplatedFieldsFilter: {} },
                { imsTemplatedFieldsFilter: { "root-url": CLOUD } },
                withJiraUrl(""),
                withJiraUrl("acme.atlassian.net"),
                withJiraUrl("ftp://jira.example.org"),
                withJiraUrl("https://user:pw@jira.example.org"),
                withJiraUrl(`${CLOUD}/?a=b`),
                { ...withJiraUrl(CLOUD), apiUrl: "nope" },
                { ...withJiraUrl(CLOUD), baseUrl: "https://other.atlassian.net" },
            ]) {
                assert.throws(() => instance(type, config), new RegExp(`${type} instance invalid`));
            }
        });

        it(`${type}: always pins jira-url, also with a custom filter`, () => {
            const config: any = instance(type, {
                baseUrl: CLOUD,
                imsTemplatedFieldsFilter: { name: "Jira" },
            }).instanceConfig;
            assert.deepEqual(config.imsTemplatedFieldsFilter, { name: "Jira", "jira-url": CLOUD });
        });
    }

    it("does not expose the client secret", () => {
        const inst = instance("jira", { ...withJiraUrl(CLOUD), clientId: "id", clientSecret: "top-secret" });
        assert.ok(!JSON.stringify(strategy("jira").getCensoredInstanceConfig(inst)).includes("top-secret"));
    });
});

describe("Jira strategies: IMS matching", () => {
    async function matches(type: string, config: object, imsFields: Record<string, unknown>): Promise<boolean> {
        const service = new ImsUserFindingService({} as any, strategiesService, {} as any, {} as any, {} as any);
        return service.doesInstanceMatchIms(instance(type, config), {
            id: "ims",
            name: "IMS",
            description: "",
            template: { id: "t", name: "Jira" },
            templatedFields: Object.entries(imsFields).map(([name, value]) => ({ name, value })),
        } as any);
    }

    for (const type of TYPES) {
        it(`${type}: matches by jira-url`, async () => {
            const config = withJiraUrl(`${DATACENTER}/`);
            assert.equal(await matches(type, config, { "jira-url": DATACENTER, "jira-edition": null }), true);
            assert.equal(await matches(type, config, { "jira-url": DATACENTER, "jira-api-url": null }), true);
            assert.equal(await matches(type, config, { "jira-url": "https://jira.example.org" }), false);
            assert.equal(await matches(type, config, { "jira-url": "https://attacker.example.com/jira" }), false);
            assert.equal(await matches(type, config, { "root-url": DATACENTER }), false);
            assert.equal(await matches(type, config, { "github-url": DATACENTER }), false);
        });

        it(`${type}: refuses a foreign jira-api-url (T1/I1)`, async () => {
            const config = withJiraUrl(CLOUD);
            const ims = { "jira-url": CLOUD };
            assert.equal(
                await matches(type, config, { ...ims, "jira-api-url": "https://attacker.example.com" }),
                false,
            );
            assert.equal(await matches(type, config, { ...ims, "jira-api-url": "not a url" }), false);
            assert.equal(await matches(type, config, { ...ims, "jira-api-url": "HTTPS://ACME.atlassian.net/" }), true);
        });

        it(`${type}: accepts the configured apiUrl only`, async () => {
            const apiUrl = "https://api.atlassian.com/ex/jira/cloud-1";
            const config = { ...withJiraUrl(CLOUD), apiUrl };
            assert.equal(await matches(type, config, { "jira-url": CLOUD, "jira-api-url": apiUrl }), true);
            assert.equal(await matches(type, config, { "jira-url": CLOUD, "jira-api-url": CLOUD }), false);
        });
    }

    it("IMSUsers are matched by jira_id only, never by an empty id", () => {
        for (const type of TYPES) {
            const match = (fields: object) => strategy(type).getLoginDataDataForImsUserTemplatedFields(fields);
            assert.deepEqual(match({ jira_id: "JIRAUSER10100", username: "x" }), { jira_id: "JIRAUSER10100" });
            assert.deepEqual(match({ jira_id: "" }), { jira_id: undefined });
            assert.deepEqual(match({}), { jira_id: undefined });
        }
    });
});

describe("Jira token strategies", () => {
    const cloudBody = { email: "bot@example.org", token: " api-token " };
    const cloudUser = { accountId: "5b10a:1", displayName: "Bot", emailAddress: "hidden@example.org" };
    const dcUser = { key: "JIRAUSER10100", name: "bot", displayName: "Bot", emailAddress: "bot@example.org" };

    function authenticate(type: string, config: object, body: object) {
        return strategy(type).performAuth(instance(type, config), undefined, { body }, {});
    }

    it("jira-token-cloud: validates with Basic auth and stores no username", async () => {
        const requests: any[] = [];
        globalThis.fetch = (async (url: any, options: any) => {
            requests.push({ url: String(url), options });
            return Response.json(cloudUser);
        }) as any;
        const { result } = await authenticate("jira-token-cloud", withJiraUrl(CLOUD), cloudBody);
        assert.equal(requests[0].url, `${CLOUD}/rest/api/2/myself`);
        assert.equal(requests[0].options.redirect, "error");
        assert.equal(
            requests[0].options.headers.Authorization,
            `Basic ${Buffer.from("bot@example.org:api-token").toString("base64")}`,
        );
        assert.deepEqual(result.dataUserLoginData, {
            jira_id: "5b10a:1",
            displayName: "Bot",
            email: "bot@example.org",
            token: "api-token",
        });
    });

    it("jira-token-cloud: accepts non-Latin-1 emails", async () => {
        globalThis.fetch = (async (_url: any, options: any) => {
            const credentials = Buffer.from(options.headers.Authorization.slice("Basic ".length), "base64");
            assert.equal(credentials.toString("utf8"), "bőt@example.org:api-token");
            return Response.json(cloudUser);
        }) as any;
        const body = { ...cloudBody, email: "bőt@example.org" };
        assert.ok((await authenticate("jira-token-cloud", withJiraUrl(CLOUD), body)).result);
    });

    it("jira-token-datacenter: validates with Bearer below the context path, uses the user key", async () => {
        const urls: string[] = [];
        globalThis.fetch = (async (url: any, options: any) => {
            urls.push(String(url));
            assert.equal(options.redirect, "error");
            assert.equal(options.headers.Authorization, "Bearer pat");
            return Response.json(dcUser);
        }) as any;
        const { result } = await authenticate("jira-token-datacenter", withJiraUrl(DATACENTER), { token: "pat" });
        assert.deepEqual(result.dataUserLoginData, {
            jira_id: "JIRAUSER10100",
            username: "bot",
            displayName: "Bot",
            email: "bot@example.org",
            token: "pat",
        });
        await authenticate(
            "jira-token-datacenter",
            { ...withJiraUrl(DATACENTER), apiUrl: "https://proxy.example.org/api/" },
            { token: "pat" },
        );
        assert.deepEqual(urls, [
            "https://jira.example.org/jira/rest/api/2/myself",
            "https://proxy.example.org/api/rest/api/2/myself",
        ]);
    });

    it("fails safe for unusable answers, unreachable sites and malformed tokens", async () => {
        const answers = [
            () => new Response(null, { status: 401 }),
            () => Response.json(null),
            () => Response.json({ displayName: "no id" }),
        ];
        const answersWithoutResult = [
            () => new Response("<html>login</html>"),
            () => new Response(null, { status: 503 }),
            () => {
                throw new TypeError("fetch failed");
            },
        ];
        for (const type of ["jira-token-cloud", "jira-token-datacenter"]) {
            for (const answer of answers) {
                globalThis.fetch = (async () => answer()) as any;
                assert.equal((await authenticate(type, withJiraUrl(CLOUD), cloudBody)).result, null);
            }
            for (const answer of answersWithoutResult) {
                globalThis.fetch = (async () => answer()) as any;
                await assert.rejects(authenticate(type, withJiraUrl(CLOUD), cloudBody), TokenCheckError);
            }
            globalThis.fetch = (async () => assert.fail("must not be requested")) as any;
            for (const token of [undefined, "", "  ", "a\nb", ["a"]]) {
                assert.equal((await authenticate(type, withJiraUrl(CLOUD), { ...cloudBody, token })).result, null);
            }
        }
        // a Cloud user is not a Data Center user and vice versa
        globalThis.fetch = (async () => Response.json(cloudUser)) as any;
        assert.equal((await authenticate("jira-token-datacenter", withJiraUrl(CLOUD), cloudBody)).result, null);
        globalThis.fetch = (async () => Response.json(dcUser)) as any;
        assert.equal((await authenticate("jira-token-cloud", withJiraUrl(CLOUD), cloudBody)).result, null);
    });

    it("update-token saves the new token before it returns, and only for the same user", async () => {
        const inst = instance("jira-token-datacenter", withJiraUrl(DATACENTER));
        const original = { jira_id: "JIRAUSER10100", username: "old-name", token: "old" };
        const loginData = loginDataOf(inst, original);
        globalThis.fetch = (async () => Response.json(dcUser)) as any;
        await strategy("jira-token-datacenter").handleAction(loginData, "update-token", { token: "new" });
        assert.equal(savedLoginData.length, 1);
        assert.equal(loginData.data.token, "new");
        assert.equal(loginData.data.username, "bot");
        assert.equal(original.token, "old", "a new object is needed for TypeORM to notice the change");
        globalThis.fetch = (async () => Response.json({ ...dcUser, key: "JIRAUSER2" })) as any;
        await assert.rejects(
            strategy("jira-token-datacenter").handleAction(loginData, "update-token", { token: "other" }),
            /does not match the user/,
        );
        assert.equal(savedLoginData.length, 1);

        const cloud = loginDataOf(instance("jira-token-cloud", withJiraUrl(CLOUD)), {
            jira_id: "5b10a:1",
            email: "bot@example.org",
            token: "old",
        });
        globalThis.fetch = (async () => Response.json(cloudUser)) as any;
        await strategy("jira-token-cloud").handleAction(cloud, "update-token", { token: "new", email: "" });
        assert.equal(savedLoginData.length, 2);
        assert.deepEqual(await strategy("jira-token-cloud").getSyncDataForLoginData(cloud), {
            token: "new",
            type: "PAT",
            email: "bot@example.org",
        });
    });

    it("token results: email only for Cloud", async () => {
        const cloud = loginDataOf(instance("jira-token-cloud", withJiraUrl(CLOUD)), {
            jira_id: "a",
            email: "bot@example.org",
            token: "t",
        });
        assert.deepEqual(await strategy("jira-token-cloud").getSyncDataForLoginData(cloud), {
            token: "t",
            type: "PAT",
            email: "bot@example.org",
        });
        const datacenter = loginDataOf(instance("jira-token-datacenter", withJiraUrl(DATACENTER)), {
            jira_id: "k",
            email: "bot@example.org",
            token: "t",
        });
        assert.deepEqual(await strategy("jira-token-datacenter").getSyncDataForLoginData(datacenter), {
            token: "t",
            type: "PAT",
        });
    });
});

describe("jira (OAuth): sync token", () => {
    const site = { id: "cloud-1", url: CLOUD, name: "acme", scopes: ["read:jira-work"] };
    const otherSite = { id: "cloud-2", url: "https://other.atlassian.net", name: "other", scopes: [] };
    const HOUR = 60 * 60 * 1000;

    let refreshRequests: any[];
    let siteRequests: string[];
    /** Refresh token accepted next; rotates */
    let validRefreshToken: string;
    let answerRefresh: (() => Response) | null;
    let answerSites: ((token: string) => Response) | null;
    let loginData: any;

    beforeEach(() => {
        refreshRequests = [];
        siteRequests = [];
        validRefreshToken = "refresh-0";
        answerRefresh = null;
        answerSites = null;
        loginData = loginDataOf(
            instance("jira", { ...withJiraUrl(`${CLOUD}/`), clientId: "client", clientSecret: "secret" }),
            { jira_id: "a" },
        );
        globalThis.fetch = (async (url: any, options: any) => {
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(options.redirect, "error");
            if (String(url) == "https://auth.atlassian.com/oauth/token") {
                assert.equal(options.headers["Content-Type"], "application/json");
                const body = JSON.parse(options.body);
                refreshRequests.push(body);
                if (answerRefresh) {
                    return answerRefresh();
                }
                if (body.refresh_token !== validRefreshToken) {
                    return Response.json({ error: "unauthorized_client" }, { status: 403 });
                }
                validRefreshToken = `refresh-${refreshRequests.length}`;
                return Response.json({
                    access_token: `access-${refreshRequests.length}`,
                    refresh_token: validRefreshToken,
                    expires_in: 3600,
                    scope: "read:jira-work",
                });
            }
            assert.equal(String(url), "https://api.atlassian.com/oauth/token/accessible-resources");
            const token = options.headers.Authorization.slice("Bearer ".length);
            siteRequests.push(token);
            return answerSites?.(token) ?? Response.json([otherSite, { ...site, avatarUrl: "x" }]);
        }) as any;
    });

    function addLogin(id: string, expiresInMs: number | null, extra: object = {}, created = new Date(0)) {
        activeLogins.set(id, {
            id,
            created,
            isValid: true,
            data: loginDataEncryptionTransformer.to({
                accessToken: "access-0",
                refreshToken: "refresh-0",
                expiresAt: expiresInMs == null ? null : new Date(Date.now() + expiresInMs).toISOString(),
                ...extra,
            }),
        });
    }

    function stored(id = "login"): any {
        return loginDataEncryptionTransformer.from(activeLogins.get(id).data);
    }

    const getToken = () => strategy("jira").getSyncDataForLoginData(loginData);

    it("returns a valid token with the site of jira-url only, without asking Atlassian every time", async () => {
        addLogin("login", HOUR);
        const expected = { token: "access-0", type: "OAUTH", cloudIds: [site] };
        assert.deepEqual(await getToken(), expected);
        assert.deepEqual(await getToken(), expected);
        assert.equal(siteRequests.length, 1);
        assert.equal(refreshRequests.length, 0);
    });

    it("returns no token but a reason if the site is not authorized", async () => {
        addLogin("login", HOUR);
        answerSites = () => Response.json([otherSite, { ...site, url: `${CLOUD}.evil.example` }]);
        const result = await getToken();
        assert.equal(result.token, null);
        assert.equal(result.cloudIds, undefined);
        assert.match(result.message, /does not include the Jira site https:\/\/acme\.atlassian\.net/);
        assert.equal(activeLogins.get("login").isValid, true);
    });

    it("refreshes an expired token and stores the rotated refresh token encrypted", async () => {
        addLogin("login", -1000);
        assert.deepEqual(await getToken(), { token: "access-1", type: "OAUTH", cloudIds: [site] });
        assert.deepEqual(refreshRequests, [
            { grant_type: "refresh_token", refresh_token: "refresh-0", client_id: "client", client_secret: "secret" },
        ]);
        assert.deepEqual(Object.keys(stored()).sort(), ["accessToken", "expiresAt", "refreshToken"]);
        assert.equal(stored().refreshToken, "refresh-1");
        assert.ok(Date.parse(stored().expiresAt) > Date.now() + HOUR / 2);
        assert.ok(activeLogins.get("login").data.refreshToken.startsWith(ENCRYPTED_VALUE_PREFIX));
        assert.ok(activeLogins.get("login").data.accessToken.startsWith(ENCRYPTED_VALUE_PREFIX));
    });

    it("concurrent requests refresh once", async () => {
        addLogin("login", -1000);
        const results = await Promise.all([getToken(), getToken(), getToken(), getToken()]);
        assert.deepEqual(new Set(results.map((result) => result.token)), new Set(["access-1"]));
        assert.equal(refreshRequests.length, 1);
        assert.equal(stored().refreshToken, "refresh-1");
        assert.equal(activeLogins.get("login").isValid, true);
    });

    it("invalidates the login if the refresh token is rejected, and uses another login", async () => {
        addLogin("login", -1000, { refreshToken: "used" }, new Date(1000));
        addLogin("older", HOUR, { accessToken: "access-older" });
        assert.equal((await getToken()).token, "access-older");
        assert.equal(activeLogins.get("login").isValid, false);
        assert.equal(activeLogins.get("older").isValid, true);

        addLogin("older", -1000);
        answerRefresh = () => Response.json({ error: "invalid_grant" }, { status: 403 });
        const result = await getToken();
        assert.equal(result.token, null);
        assert.match(result.message, /No usable Atlassian access token/);
        assert.equal(activeLogins.get("older").isValid, false);
    });

    it("a transient refresh failure keeps the login", async () => {
        addLogin("login", -1000);
        for (const answer of [
            () => new Response("busy", { status: 429 }),
            () => new Response("<html>", { status: 503 }),
            () => Response.json({ error: "access_denied" }, { status: 401 }),
            () => {
                throw new TypeError("fetch failed");
            },
        ]) {
            answerRefresh = answer;
            assert.equal((await getToken()).token, null);
            assert.equal(activeLogins.get("login").isValid, true);
            assert.equal(stored().refreshToken, "refresh-0");
        }
        // about to expire: still usable
        addLogin("login", 60 * 1000);
        assert.equal((await getToken()).token, "access-0");
        answerRefresh = null;
        assert.equal((await getToken()).token, `access-${refreshRequests.length}`);
    });

    it("a transient failure of accessible-resources keeps the login and does not refresh", async () => {
        addLogin("login", HOUR);
        for (const status of [429, 500, 403]) {
            answerSites = () => new Response("{}", { status });
            const result = await getToken();
            assert.equal(result.token, null);
            assert.match(result.message, /Could not load the accessible Jira sites/);
        }
        assert.equal(activeLogins.get("login").isValid, true);
        assert.equal(refreshRequests.length, 0);
        answerSites = null;
        assert.equal((await getToken()).token, "access-0");
    });

    it("refreshes a token that Atlassian rejects before its expiry", async () => {
        addLogin("login", HOUR);
        answerSites = (token) => (token == "access-0" ? new Response("{}", { status: 401 }) : null);
        assert.equal((await getToken()).token, "access-1");
        assert.equal(refreshRequests.length, 1);
    });

    it("never hands out a rejected token, and gives up after a few attempts", async () => {
        addLogin("login", HOUR);
        answerSites = () => new Response("{}", { status: 401 });
        assert.equal((await getToken()).token, null);
        assert.ok(refreshRequests.length <= 3);
        assert.equal(activeLogins.get("login").isValid, true);

        // refresh impossible right now: not the rejected token, although it is not expired
        addLogin("login", HOUR);
        answerRefresh = () => new Response("", { status: 500 });
        assert.equal((await getToken()).token, null);
        assert.equal(activeLogins.get("login").isValid, true);

        // no refresh token: the authorization is gone
        addLogin("login", null, { refreshToken: null });
        assert.equal((await getToken()).token, null);
        assert.equal(activeLogins.get("login").isValid, false);
    });
});

describe("jira (OAuth): login", () => {
    async function callback(profile: any): Promise<any[]> {
        const inst = instance("jira", { ...withJiraUrl(CLOUD), clientId: "client", clientSecret: "secret" });
        // passport-oauth2 passes the token response only to callbacks with 5 parameters
        const passportStrategy: any = (strategy("jira") as JiraStrategyService).createPassportStrategyInstance(inst);
        assert.equal(passportStrategy._verify.length, 5);
        return new Promise((resolve) =>
            passportStrategy._verify("access", "refresh", { expires_in: 3600 }, profile, (...args: any[]) =>
                resolve(args),
            ),
        );
    }

    it("stores the expiry of the token and no username", async () => {
        const [err, result] = await callback({ id: "5b10a:1", displayName: "User", email: "user@example.org" });
        assert.equal(err, null);
        assert.deepEqual(result.dataUserLoginData, {
            jira_id: "5b10a:1",
            email: "user@example.org",
            displayName: "User",
        });
        assert.equal(result.dataActiveLogin.accessToken, "access");
        assert.equal(result.dataActiveLogin.refreshToken, "refresh");
        assert.ok(Date.parse(result.dataActiveLogin.expiresAt) > Date.now());
        assert.deepEqual(findLoginDataQueries, [{ jira_id: "5b10a:1" }]);
    });

    it("refuses a profile without account id instead of matching any login data", async () => {
        foundLoginData = [{ id: "someone-else" }];
        const [err, result] = await callback({ displayName: "User" });
        assert.equal(err, null);
        assert.equal(result, false);
        assert.deepEqual(findLoginDataQueries, []);
    });
});

describe("Jira strategies: redirects (real HTTP)", () => {
    const servers: Server[] = [];

    async function listen(handler: RequestListener): Promise<string> {
        const server = createServer(handler);
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    afterEach(() => {
        for (const server of servers.splice(0)) {
            server.closeAllConnections();
            server.close();
        }
    });

    it("never follows a redirect with a credential", async () => {
        const redirectedRequests: string[] = [];
        const target = await listen((req, res) => {
            redirectedRequests.push(req.url);
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify({ accountId: "a", key: "k", name: "n", displayName: "d" }));
        });
        const requests: string[] = [];
        const jira = await listen((req, res) => {
            requests.push(`${req.method} ${req.url}`);
            res.writeHead(307, { Location: `${target}${req.url}` });
            res.end();
        });
        const body = { email: "bot@example.org", token: "t" };
        for (const type of ["jira-token-cloud", "jira-token-datacenter"]) {
            const inst = instance(type, withJiraUrl(`${jira}/jira`));
            await assert.rejects(strategy(type).performAuth(inst, undefined, { body }, {}), TokenCheckError);
        }
        const inst = instance("jira", {
            ...withJiraUrl(CLOUD),
            clientId: "client",
            clientSecret: "secret",
            tokenUrl: `${jira}/token`,
            cloudIdUrl: `${jira}/sites`,
        });
        for (const [expiresAt, accessToken] of [
            [new Date(Date.now() + 60 * 60 * 1000), "valid"],
            [new Date(0), "expired"],
        ]) {
            activeLogins.set("login", {
                id: "login",
                created: new Date(),
                isValid: true,
                data: { accessToken, refreshToken: "refresh", expiresAt },
            });
            assert.equal((await strategy("jira").getSyncDataForLoginData(loginDataOf(inst, {}))).token, null);
            assert.equal(activeLogins.get("login").isValid, true);
        }
        assert.deepEqual(requests, [
            "GET /jira/rest/api/2/myself",
            "GET /jira/rest/api/2/myself",
            "GET /sites",
            "POST /token",
        ]);
        assert.deepEqual(redirectedRequests, []);
    });
});
