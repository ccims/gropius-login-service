// Loads the entities in the order the app does (they import each other; a different order fails)
import { ModelModule } from "../model/model.module.js";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, generateKeyPairSync } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { RouterModule } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { Test } from "@nestjs/testing";
import { ThrottlerModule } from "@nestjs/throttler";
import { TypeOrmModule } from "@nestjs/typeorm";
import * as bcrypt from "bcrypt";
import session from "cookie-session";
import { DataSource, getMetadataArgsStorage } from "typeorm";
import { ApiOauthModule } from "../api-oauth/api-oauth.module.js";
import { GraphqlService } from "../model/graphql/graphql.service.js";
import { ActiveLogin } from "../model/postgres/ActiveLogin.entity.js";
import { LoginUser } from "../model/postgres/LoginUser.entity.js";
import { StrategyInstance } from "../model/postgres/StrategyInstance.entity.js";
import { LoginState, UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { StrategiesService } from "../model/services/strategies.service.js";
import { UserLoginDataService } from "../model/services/user-login-data.service.js";
import { OAuthSyncTokenService } from "../strategies/oauth-sync-token.service.js";
import { ApiInternalModule } from "./api-internal.module.js";

/**
 * The login, registration and link flows over HTTP with the real controllers, filters, sessions and strategies.
 * The browser, the OAuth providers and the Gropius backend are faked, the database is an in-memory SQLite.
 */

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const ENV = {
    GROPIUS_ENDPOINT: "https://gropius.example.org",
    GROPIUS_JWT_ISSUER: "gropius",
    GROPIUS_PASSPORT_STATE_JWT_ISSUER: "gropius-state",
    GROPIUS_OAUTH_PRIVATE_KEY: btoa(privateKey),
    GROPIUS_OAUTH_PUBLIC_KEY: btoa(publicKey),
    GROPIUS_LOGIN_SPECIFIC_PRIVATE_KEY: btoa(privateKey),
    GROPIUS_LOGIN_SPECIFIC_PUBLIC_KEY: btoa(publicKey),
    GROPIUS_FLOW_EXPIRATION_TIME_MS: "600000",
    GROPIUS_ACTIVE_LOGIN_EXPIRATION_TIME_MS: "600000",
    GROPIUS_ACTIVE_LOGIN_MAX_EXPIRATION_TIME_MS: "6000000",
    GROPIUS_ACCESS_TOKEN_EXPIRATION_TIME_MS: "600000",
    GROPIUS_REFRESH_TOKEN_EXPIRATION_TIME_MS: "600000",
    GROPIUS_AUTHORIZATION_CODE_EXPIRATION_TIME_MS: "600000",
    GROPIUS_PERFORM_IMS_USER_SEARCH_ON: "",
    GROPIUS_INTERNAL_BACKEND_ENDPOINT: "http://127.0.0.1:1",
};
const CODE_VERIFIER = "v".repeat(50);
const CLIENT_REDIRECT = "https://gropius.example.org/login";

const savedEnv: Record<string, string | undefined> = {};
let app: NestExpressApplication;
let baseUrl: string;
let provider: Server;
let providerUrl: string;
/** What the OAuth provider answers */
let answers: { token: () => object | number; profile: () => object | number };
let redirectedRequests: string[];
let dataSource: DataSource;
let users: { alice: LoginUser; bob: LoginUser };
let jira: StrategyInstance;
let github: StrategyInstance;
let gitlab: StrategyInstance;
let userpass: StrategyInstance;

beforeEach(async () => {
    for (const [name, value] of Object.entries(ENV)) {
        savedEnv[name] = process.env[name];
        process.env[name] = value;
    }
    redirectedRequests = [];
    answers = {
        token: () => ({ access_token: "access", refresh_token: "refresh", expires_in: 3600, token_type: "bearer" }),
        profile: () => ({ account_id: "a:1", name: "Jira User", id: 7, node_id: "n7", login: "hub", username: "lab" }),
    };
    provider = createServer((req, res) => {
        const path = new URL(req.url, "http://x").pathname;
        if (path.startsWith("/elsewhere")) {
            redirectedRequests.push(path);
        }
        const answer = path.endsWith("/token") ? answers.token() : path.endsWith("/sites") ? [] : answers.profile();
        res.writeHead(typeof answer === "number" ? answer : 200, {
            "Content-Type": "application/json",
            Location: `${providerUrl}/elsewhere${path}`,
        });
        res.end(JSON.stringify(typeof answer === "number" ? { message: "internal 10.0.0.5" } : answer));
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;

    // SQLite has no enum type
    getMetadataArgsStorage().columns.find(
        (column) => column.target === UserLoginData && column.propertyName == "state",
    ).options.type = "simple-enum";
    const module = await Test.createTestingModule({
        imports: [
            ThrottlerModule.forRoot([{ ttl: 1, limit: 1000 }]),
            TypeOrmModule.forRoot({
                type: "better-sqlite3",
                database: ":memory:",
                autoLoadEntities: true,
                synchronize: true,
            }),
            ModelModule,
            ApiInternalModule,
            ApiOauthModule,
            RouterModule.register([
                { path: "auth/api/internal", module: ApiInternalModule },
                { path: "auth/oauth", module: ApiOauthModule },
            ]),
        ],
    })
        .overrideProvider(GraphqlService)
        .useValue({
            request: async (_document: unknown, { input }: any) => ({
                createGropiusUser: { gropiusUser: { id: `neo-${input.username}` } },
            }),
        })
        .compile();
    app = module.createNestApplication<NestExpressApplication>({ logger: false });
    app.use(session({ name: "session", secret: "secret", path: "/auth", httpOnly: true, sameSite: "lax" }));
    await app.listen(0, "127.0.0.1");
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

    dataSource = app.get(DataSource);
    const loginDataService = app.get(UserLoginDataService, { strict: false });
    // `@>` only exists on Postgres
    loginDataService.findForStrategyWithDataContaining = async (instance, data, manager = dataSource.manager) => {
        const all = await manager.findBy(UserLoginData, { strategyInstance: { id: instance.id } });
        return all.filter((loginData) => Object.entries(data).every(([key, value]) => loginData.data[key] === value));
    };
    loginDataService.findForStrategyAndUsernameWithDataContaining = async (instance, _data, username) =>
        loginDataService.findBy({ strategyInstance: { id: instance.id }, user: { username } });

    const strategies = app.get(StrategiesService, { strict: false });
    const createInstance = (type: string, instanceConfig: object) =>
        strategies.getStrategyByName(type).createOrUpdateNewInstance({ type, name: type, instanceConfig } as any);
    const client = { clientId: "client", clientSecret: "secret" };
    jira = await createInstance("jira", {
        baseUrl: "https://acme.atlassian.net",
        authorizationUrl: `${providerUrl}/authorize`,
        tokenUrl: `${providerUrl}/token`,
        userProfileUrl: `${providerUrl}/me`,
        cloudIdUrl: `${providerUrl}/sites`,
        ...client,
    });
    github = await createInstance("github", {
        baseUrl: providerUrl,
        tokenUrl: `${providerUrl}/token`,
        userProfileUrl: `${providerUrl}/me`,
        ...client,
    });
    gitlab = await createInstance("gitlab", { baseUrl: providerUrl, ...client });
    userpass = await createInstance("userpass", {});

    const createUser = async (username: string) => {
        const user = await dataSource.manager.save(
            Object.assign(new LoginUser(), { username, neo4jId: `neo-${username}`, revokeTokensBefore: new Date() }),
        );
        await dataSource.manager.save(
            Object.assign(new UserLoginData(), {
                data: { username, password: await bcrypt.hash("password", 4) },
                state: LoginState.VALID,
                user: Promise.resolve(user),
                strategyInstance: Promise.resolve(userpass),
            }),
        );
        return user;
    };
    users = { alice: await createUser("alice"), bob: await createUser("bob") };
});

afterEach(async () => {
    await app.close();
    provider.closeAllConnections();
    provider.close();
    for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    }
});

class Browser {
    cookies = new Map<string, string>();

    async request(path: string, body?: Record<string, string>): Promise<{ url?: URL; status: number; json?: any }> {
        const response = await fetch(new URL(path, baseUrl), {
            method: body ? "POST" : "GET",
            headers: { Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join("; ") },
            body: body && new URLSearchParams(body),
            redirect: "manual",
        });
        for (const cookie of response.headers.getSetCookie()) {
            const [, name, value] = /^([^=]+)=([^;]*)/.exec(cookie);
            this.cookies.set(name, value);
        }
        const location = response.headers.get("location");
        const text = await response.text();
        return {
            status: response.status,
            url: location ? new URL(location, ENV.GROPIUS_ENDPOINT) : undefined,
            json: text.startsWith("{") ? JSON.parse(text) : undefined,
        };
    }

    /** The tokens a freshly loaded page of the login frontend gets */
    async tokens(): Promise<{ csrf: string; flow: string }> {
        const { json: csrf } = await this.request("/auth/api/internal/auth/csrf");
        const { json: flow } = await this.request("/auth/api/internal/auth/flow");
        return { csrf: csrf.csrf, flow: flow.id };
    }

    private async authorize(): Promise<URL> {
        const query = new URLSearchParams({
            state: "client-state",
            redirect_uri: CLIENT_REDIRECT,
            client_id: "gropius-auth-client",
            scope: "backend",
            code_challenge: createHash("sha256").update(CODE_VERIFIER).digest("base64url"),
            code_challenge_method: "S256",
            response_type: "code",
        });
        return (await this.request(`/auth/oauth/authorize?${query}`)).url;
    }

    async startLogin() {
        assert.equal((await this.authorize()).pathname, "/auth/flow/login");
    }

    async passwordLogin(username: string, password = "password") {
        const body = { ...(await this.tokens()), username, password };
        return (await this.request(`/auth/api/internal/auth/submit/${userpass.id}/login`, body)).url;
    }

    /** Opens Gropius: returns the code a valid session gets without a login, undefined if the user has to log in */
    async silentLogin(): Promise<string | undefined> {
        return (await this.authorize()).searchParams.get("code") ?? undefined;
    }

    async redeem(code: string) {
        return this.request("/auth/oauth/token", {
            grant_type: "authorization_code",
            client_id: "gropius-auth-client",
            code,
            code_verifier: CODE_VERIFIER,
        });
    }

    async refresh(refreshToken: string) {
        return this.request("/auth/oauth/token", {
            grant_type: "refresh_token",
            client_id: "gropius-auth-client",
            refresh_token: refreshToken,
        });
    }

    /** Logs in with the password, returns the refresh token */
    async login(username: string): Promise<string> {
        await this.startLogin();
        const { json } = await this.redeem((await this.passwordLogin(username)).searchParams.get("code"));
        assert.ok(json.refresh_token, JSON.stringify(json));
        return json.refresh_token;
    }

    async logout(mode: "current" | "everywhere") {
        const { csrf } = await this.tokens();
        assert.equal((await this.request(`/auth/api/internal/auth/logout/${mode}`, { csrf })).status, 201);
    }

    /** Changes the session cookie, signed like the server does */
    editSession(edit: (session: any) => void) {
        const session = JSON.parse(Buffer.from(this.cookies.get("session"), "base64").toString());
        edit(session);
        const value = Buffer.from(JSON.stringify(session)).toString("base64");
        this.cookies.set("session", value);
        this.cookies.set("session.sig", createHmac("sha1", "secret").update(`session=${value}`).digest("base64url"));
    }

    async startLinking(username: string) {
        await this.startLogin();
        assert.ok((await this.passwordLogin(username)).searchParams.get("code"));
        await this.request("/auth/api/internal/auth/flow/start-link", {});
    }

    /** Clicks on an instance, returns the state the provider gets */
    async redirectTo(instance: StrategyInstance, mode: string): Promise<string> {
        const { url } = await this.request(
            `/auth/api/internal/auth/redirect/${instance.id}/${mode}`,
            await this.tokens(),
        );
        assert.equal(url.origin, providerUrl, url.toString());
        return url.searchParams.get("state");
    }

    async callback(instance: StrategyInstance, query: Record<string, string>): Promise<URL> {
        const { url } = await this.request(
            `/auth/api/internal/auth/callback/${instance.id}?${new URLSearchParams(query)}`,
        );
        return url;
    }
}

function accountsOf(user: LoginUser, instance: StrategyInstance): Promise<number> {
    return dataSource.manager.countBy(UserLoginData, {
        user: { id: user.id },
        strategyInstance: { id: instance.id },
        state: LoginState.VALID,
    });
}

describe("another attempt after an error on the way back from the provider", () => {
    let browser: Browser;
    beforeEach(() => {
        browser = new Browser();
    });

    async function deny(mode: string): Promise<{ state: string; url: URL }> {
        const state = await browser.redirectTo(jira, mode);
        return { state, url: await browser.callback(jira, { error: "access_denied", state }) };
    }

    it("works when linking after a denied consent", async () => {
        await browser.startLinking("alice");
        for (let attempt = 0; attempt < 2; attempt++) {
            const { url } = await deny("register-sync");
            assert.equal(url.pathname, "/auth/flow/register-additional");
            assert.match(url.searchParams.get("error"), /access was denied/);
        }
        const state = await browser.redirectTo(jira, "register-sync");
        assert.equal((await browser.callback(jira, { code: "c", state })).pathname, "/auth/flow/account");
        assert.equal(await accountsOf(users.alice, jira), 1);
    });

    it("works when linking after an account that is linked to another user", async () => {
        await browser.startLinking("alice");
        let state = await browser.redirectTo(jira, "register");
        await browser.callback(jira, { code: "c", state });

        const other = new Browser();
        await other.startLinking("bob");
        state = await other.redirectTo(jira, "register");
        const url = await other.callback(jira, { code: "c", state });
        assert.equal(url.pathname, "/auth/flow/register-additional");
        assert.match(url.searchParams.get("error"), /already linked to another/);

        answers.profile = () => ({ account_id: "a:2", name: "Second" });
        state = await other.redirectTo(jira, "register");
        assert.equal((await other.callback(jira, { code: "c", state })).pathname, "/auth/flow/account");
        assert.equal(await accountsOf(users.bob, jira), 1);
    });

    it("works for a password login after a denied consent", async () => {
        await browser.startLogin();
        const { url } = await deny("login");
        assert.equal(url.pathname, "/auth/flow/login");
        assert.match((await browser.passwordLogin("alice", "wrong")).searchParams.get("error"), /incorrect/);
        const done = await browser.passwordLogin("alice");
        assert.equal(done.origin + done.pathname, CLIENT_REDIRECT);
        assert.equal(done.searchParams.get("state"), "client-state");
        assert.ok(done.searchParams.get("code"));
    });

    it("works after an unknown account", async () => {
        await browser.startLogin();
        jira.doesImplicitRegister = false;
        await dataSource.manager.save(jira);
        const state = await browser.redirectTo(jira, "login");
        const url = await browser.callback(jira, { code: "c", state });
        assert.equal(url.searchParams.get("error"), "Invalid user credentials.");
        assert.ok((await browser.passwordLogin("alice")).searchParams.get("code"));
    });

    it("does not accept a callback of an earlier attempt", async () => {
        await browser.startLinking("alice");
        const { state: oldState } = await deny("register");
        const state = await browser.redirectTo(jira, "register");
        assert.notEqual(state, oldState);
        for (const query of [{ code: "old" }, { error: "access_denied" }]) {
            const url = await browser.callback(jira, { ...query, state: oldState });
            assert.equal(url.searchParams.get("error"), "server_error");
        }
        assert.equal(await accountsOf(users.alice, jira), 0);
        // and it does not disturb the current attempt
        assert.equal((await browser.callback(jira, { code: "c", state })).pathname, "/auth/flow/account");
        assert.equal(await accountsOf(users.alice, jira), 1);
    });

    it("does not accept a callback without a new redirect", async () => {
        await browser.startLinking("alice");
        const { state } = await deny("register");
        const url = await browser.callback(jira, { code: "c", state });
        assert.equal(url.searchParams.get("error"), "server_error");
        assert.equal(await accountsOf(users.alice, jira), 0);
    });

    it("does not accept the callback or tokens of a finished flow", async () => {
        await browser.startLinking("alice");
        const tokens = await browser.tokens();
        const state = await browser.redirectTo(jira, "register");
        await browser.callback(jira, { code: "c", state });
        const activeLogins = await dataSource.manager.count(ActiveLogin);
        assert.equal((await browser.callback(jira, { code: "c", state })).searchParams.get("error"), "server_error");
        const { url } = await browser.request(`/auth/api/internal/auth/redirect/${jira.id}/register`, tokens);
        assert.equal(url.searchParams.get("error"), "server_error");
        assert.equal((await browser.tokens()).flow, undefined);
        assert.equal(await dataSource.manager.count(ActiveLogin), activeLogins);
    });

    it("does not accept the state of another session, nor one that was made up", async () => {
        const attacker = new Browser();
        await attacker.startLinking("bob");
        const attackerState = await attacker.redirectTo(jira, "register");
        await browser.startLinking("alice");
        const state = await browser.redirectTo(jira, "register");
        for (const forged of [{ state: attackerState }, { state: "x" }, {}]) {
            for (const query of [{ code: "attacker" }, { error: "access_denied" }]) {
                const url = await browser.callback(jira, { ...query, ...forged });
                assert.equal(url.searchParams.get("error"), "server_error");
            }
        }
        assert.equal((await browser.callback(jira, { code: "c", state })).pathname, "/auth/flow/account");
    });

    it("does not extend the flow", async (t) => {
        await browser.startLogin();
        const start = Date.now();
        t.mock.timers.enable({ apis: ["Date"], now: start + 550_000 });
        await deny("login");
        t.mock.timers.setTime(start + 595_000);
        assert.ok((await browser.tokens()).flow);
        t.mock.timers.setTime(start + 605_000);
        assert.equal((await browser.tokens()).flow, undefined);
    });

    it("ends if the client got the error", async () => {
        await browser.startLinking("alice");
        let state = await browser.redirectTo(jira, "register");
        await browser.callback(jira, { code: "c", state });
        await dataSource.manager.update(
            UserLoginData,
            { strategyInstance: { id: jira.id } },
            { state: LoginState.BLOCKED },
        );
        const other = new Browser();
        await other.startLogin();
        state = await other.redirectTo(jira, "login");
        const url = await other.callback(jira, { code: "c", state });
        assert.equal(url.origin + url.pathname, CLIENT_REDIRECT);
        assert.match(url.searchParams.get("error_description"), /blocked/);
        assert.equal((await other.passwordLogin("alice")).searchParams.has("code"), false);
    });
});

describe("a provider that fails while linking or logging in", () => {
    it("leads back to the page with a message, and another attempt works", async () => {
        const good = answers;
        for (const [instance, failing] of [
            [jira, "token"],
            [jira, "profile"],
            [github, "token"],
            [github, "profile"],
            [gitlab, "token"],
            [gitlab, "profile"],
        ] as const) {
            for (const link of [true, false]) {
                const name = `${instance.type} ${failing} ${link}`;
                const browser = new Browser();
                await (link ? browser.startLinking("alice") : browser.startLogin());
                answers = { ...good, [failing]: () => 500 };
                const state = await browser.redirectTo(instance, link ? "register-sync" : "login");
                const url = await browser.callback(instance, { code: "c", state });
                assert.equal(url.pathname, link ? "/auth/flow/register-additional" : "/auth/flow/login", name);
                assert.match(url.searchParams.get("error"), /could not be completed|Could not load user/, name);
                assert.doesNotMatch(url.toString(), /10\.0\.0\.5|127\.0\.0\.1/, name);
                assert.equal(url.searchParams.get("strategy_instance"), instance.id, name);
                answers = good;
                await browser.redirectTo(instance, "login");
            }
        }
    });

    it("does not follow a redirect of the token or profile request", async () => {
        const good = answers;
        const browser = new Browser();
        await browser.startLinking("alice");
        for (const instance of [jira, github, gitlab]) {
            for (const failing of ["token", "profile"]) {
                for (const status of [302, 307]) {
                    answers = good;
                    const state = await browser.redirectTo(instance, "register");
                    answers = { ...good, [failing]: () => status };
                    const url = await browser.callback(instance, { code: "c", state });
                    assert.ok(url.searchParams.get("error"), `${instance.type} ${failing} ${status}`);
                }
            }
            assert.equal(await accountsOf(users.alice, instance), 0);
        }
        assert.deepEqual(redirectedRequests, []);
    });

    it("also if it reports the error itself", async () => {
        const browser = new Browser();
        await browser.startLinking("alice");
        const state = await browser.redirectTo(jira, "register");
        const url = await browser.callback(jira, { error: "temporarily_unavailable", state });
        assert.equal(url.pathname, "/auth/flow/register-additional");
        assert.match(url.searchParams.get("error"), /could not be completed/);
    });
});

describe("an instance whose secret was overwritten by the placeholder", () => {
    it("says what to configure instead of asking the provider", async () => {
        for (const instance of [jira, github, gitlab]) {
            instance.instanceConfig = { ...instance.instanceConfig, clientSecret: "**********" };
            await dataSource.manager.save(instance);
            for (const link of [true, false]) {
                const browser = new Browser();
                await (link ? browser.startLinking("alice") : browser.startLogin());
                const { url } = await browser.request(
                    `/auth/api/internal/auth/redirect/${instance.id}/${link ? "register" : "login"}`,
                    await browser.tokens(),
                );
                assert.equal(url.pathname, link ? "/auth/flow/register-additional" : "/auth/flow/login");
                assert.match(url.searchParams.get("error"), /administrator has to enter clientSecret again/);
                if (!link) {
                    assert.ok((await browser.passwordLogin("alice")).searchParams.get("code"));
                }
            }
        }
    });
});

describe("refreshing a session", () => {
    async function login() {
        const browser = new Browser();
        const refreshToken = await browser.login("alice");
        return () => browser.refresh(refreshToken);
    }

    it("works, and only once per token", async () => {
        const refresh = await login();
        assert.ok((await refresh()).json.access_token);
        for (let attempt = 0; attempt < 2; attempt++) {
            const { status, json } = await refresh();
            assert.equal(status, 400);
            assert.equal(json.error, "invalid_grant");
        }
    });

    it("asks to log in again if the login was deleted, is invalid or expired", async () => {
        const changes = [
            () => dataSource.manager.deleteAll(ActiveLogin),
            () => dataSource.manager.updateAll(ActiveLogin, { isValid: false }),
            () => dataSource.manager.updateAll(ActiveLogin, { expires: new Date(0) }),
        ];
        for (const change of changes) {
            const refresh = await login();
            await change();
            const { status, json } = await refresh();
            assert.equal(status, 400);
            assert.equal(json.error, "invalid_grant");
            assert.match(json.error_description, /log in again/i);
        }
    });
});

describe("redeeming a code", () => {
    it("asks to log in again if the login was deleted, is invalid or expired", async () => {
        for (const change of [
            () => dataSource.manager.deleteAll(ActiveLogin),
            () => dataSource.manager.updateAll(ActiveLogin, { isValid: false }),
            () => dataSource.manager.updateAll(ActiveLogin, { expires: new Date(0) }),
        ]) {
            const browser = new Browser();
            await browser.startLogin();
            const code = (await browser.passwordLogin("alice")).searchParams.get("code");
            await change();
            const { status, json } = await browser.redeem(code);
            assert.equal(status, 400);
            assert.equal(json.error, "invalid_grant");
            assert.match(json.error_description, /log in again/i);
        }
    });
});

describe("logout", () => {
    let first: Browser;
    let second: Browser;
    beforeEach(() => {
        first = new Browser();
        second = new Browser();
    });

    it("everywhere ends all sessions of the user, and only of this user", async () => {
        const other = new Browser();
        const refreshTokens = [await first.login("alice"), await second.login("alice")];
        const otherRefreshToken = await other.login("bob");
        assert.ok(await second.silentLogin());

        await first.logout("everywhere");
        for (const [index, browser] of [first, second].entries()) {
            assert.equal(await browser.silentLogin(), undefined);
            const { status, json } = await browser.refresh(refreshTokens[index]);
            assert.equal(status, 400);
            assert.equal(json.error, "invalid_grant");
        }
        assert.ok(await other.silentLogin());
        assert.ok((await other.refresh(otherRefreshToken)).json.access_token);
    });

    it("everywhere ends what another browser has started", async () => {
        await second.startLinking("alice");
        const state = await second.redirectTo(jira, "register");
        await first.login("alice");
        await first.logout("everywhere");
        assert.equal((await second.callback(jira, { code: "c", state })).searchParams.get("error"), "server_error");
        assert.equal(await accountsOf(users.alice, jira), 0);
    });

    it("everywhere also refuses a code that was not redeemed yet", async () => {
        await first.login("alice");
        await second.login("alice");
        const code = await second.silentLogin();
        await first.logout("everywhere");
        const { status, json } = await second.redeem(code);
        assert.equal(status, 400);
        assert.equal(json.error, "invalid_grant");
        assert.equal(json.access_token, undefined);
    });

    it("everywhere allows to log in again right away, in the same second", async () => {
        await new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() % 1000)));
        await first.login("alice");
        await second.login("alice");
        await first.logout("everywhere");
        assert.equal(await second.silentLogin(), undefined);
        for (const browser of [first, second]) {
            const refreshToken = await browser.login("alice");
            assert.ok((await browser.redeem(await browser.silentLogin())).json.access_token);
            assert.ok((await browser.refresh(refreshToken)).json.access_token);
        }
    });

    it("everywhere keeps the sync logins", async () => {
        await first.startLinking("alice");
        const state = await first.redirectTo(jira, "register-sync");
        assert.equal((await first.callback(jira, { code: "c", state })).pathname, "/auth/flow/account");
        await first.logout("everywhere");
        const loginData = await dataSource.manager.findOneByOrFail(UserLoginData, {
            strategyInstance: { id: jira.id },
        });
        assert.equal(await app.get(OAuthSyncTokenService, { strict: false }).getSyncToken(loginData, null), "access");
    });

    it("everywhere ends a session that was logged in with a sync login", async () => {
        await first.startLinking("alice");
        let state = await first.redirectTo(jira, "register-sync");
        await first.callback(jira, { code: "c", state });
        await second.startLogin();
        state = await second.redirectTo(jira, "login");
        assert.ok((await second.callback(jira, { code: "c", state })).searchParams.get("code"));
        await dataSource.manager.updateAll(ActiveLogin, { supportsSync: true });
        await first.logout("everywhere");
        assert.equal(await second.silentLogin(), undefined);
    });

    it("current only ends its own session", async () => {
        const refreshToken = await first.login("alice");
        const otherRefreshToken = await second.login("alice");
        await first.logout("current");
        assert.equal(await first.silentLogin(), undefined);
        assert.equal((await first.refresh(refreshToken)).json.error, "invalid_grant");
        assert.ok(await second.silentLogin());
        assert.ok((await second.refresh(otherRefreshToken)).json.access_token);
    });

    it("a new user stays logged in after the registration", async () => {
        await first.startLogin();
        const state = await first.redirectTo(jira, "register");
        assert.equal((await first.callback(jira, { code: "c", state })).pathname, "/auth/flow/register");
        const { url } = await first.request("/auth/api/internal/auth/register/callback", {
            ...(await first.tokens()),
            username: "eve",
            displayName: "Eve",
        });
        assert.ok((await first.redeem(url.searchParams.get("code"))).json.access_token);
        assert.ok(await first.silentLogin());
        await second.login("alice");
        await second.logout("everywhere");
        assert.ok(await first.silentLogin());
    });

    it("sessions from before the update are kept, unless they were ended", async () => {
        await first.login("alice");
        await second.login("alice");
        for (const browser of [first, second]) {
            browser.editSession((session) => {
                delete session.authenticated_at;
                session.issued_at -= 100;
            });
        }
        await dataSource.manager.update(LoginUser, users.alice.id, {
            revokeTokensBefore: new Date(Date.now() - 200_000),
        });
        assert.ok(await first.silentLogin());
        assert.ok(await second.silentLogin());
        await first.logout("everywhere");
        assert.equal(await second.silentLogin(), undefined);
    });
});
