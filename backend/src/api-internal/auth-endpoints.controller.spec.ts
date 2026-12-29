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
import { AuthClient } from "../model/postgres/AuthClient.entity.js";
import { LoginUser } from "../model/postgres/LoginUser.entity.js";
import { StrategyInstance } from "../model/postgres/StrategyInstance.entity.js";
import { LoginState, UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { StrategiesService } from "../model/services/strategies.service.js";
import { UserLoginDataService } from "../model/services/user-login-data.service.js";
import { OAuthSyncTokenService } from "../strategies/oauth-sync-token.service.js";
import { DeviceAuthorization } from "../model/postgres/DeviceAuthorization.entity.js";
import { pageProtection } from "../util/page-protection.js";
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
    app.use("/auth", pageProtection);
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

describe("sign-in of a program on the computer", () => {
    const redirect = "http://127.0.0.1:49152/callback";
    let browser: Browser;
    beforeEach(() => {
        browser = new Browser();
    });

    function authorize(changes: Record<string, string> = {}) {
        const query = new URLSearchParams({
            state: "program-state",
            redirect_uri: redirect,
            client_id: "gropius-native-client",
            scope: "backend",
            code_challenge: createHash("sha256").update(CODE_VERIFIER).digest("base64url"),
            code_challenge_method: "S256",
            response_type: "code",
            ...changes,
        });
        return browser.request(`/auth/oauth/authorize?${query}`);
    }

    async function answerPrompt(consent: boolean): Promise<URL> {
        const body = { ...(await browser.tokens()), consent: `${consent}` };
        return (await browser.request("/auth/api/internal/auth/prompt/callback", body)).url;
    }

    function redeem(code: string, redirectUri: string) {
        return browser.request("/auth/oauth/token", {
            grant_type: "authorization_code",
            client_id: "gropius-native-client",
            redirect_uri: redirectUri,
            code,
            code_verifier: CODE_VERIFIER,
        });
    }

    for (const address of [
        redirect,
        "http://localhost:1/callback",
        "http://localhost:80/callback",
        "http://[::1]:65535/callback",
    ]) {
        it(`sends the code to ${address} after the user agreed`, async () => {
            assert.equal((await authorize({ redirect_uri: address })).url.pathname, "/auth/flow/login");
            assert.equal((await browser.passwordLogin("alice")).pathname, "/auth/flow/prompt");
            const { json: shown } = await browser.request("/auth/api/internal/auth/prompt/data");
            assert.equal(shown.clientName, "a program outside the browser");
            assert.equal(shown.username, "alice");
            assert.equal(shown.redirect, address);
            assert.deepEqual(shown.scope, ["backend"]);

            const url = await answerPrompt(true);
            assert.equal(url.origin + url.pathname, new URL(address).origin + "/callback");
            assert.equal(url.searchParams.get("state"), "program-state");
            const { status, json } = await redeem(url.searchParams.get("code"), address);
            assert.equal(status, 201);
            assert.ok(json.access_token);
        });
    }

    for (const address of [
        "",
        "http://127.0.0.1/callback",
        "http://127.0.0.1:/callback",
        "http://127.0.0.1:0/callback",
        "http://127.0.0.1:080/callback",
        "http://127.0.0.1:65536/callback",
        "http://127.0.0.1:123456/callback",
        "http://127.0.0.1:-1/callback",
        "http://127.0.0.1:1e3/callback",
        "http://127.0.0.1:١/callback",
        "https://127.0.0.1:3000/callback",
        "HTTP://127.0.0.1:3000/callback",
        "http://LOCALHOST:3000/callback",
        "http://127.0.0.1:3000",
        "http://127.0.0.1:3000/",
        "http://127.0.0.1:3000/callback/",
        "http://127.0.0.1:3000/Callback",
        "http://127.0.0.1:3000//callback",
        "http://127.0.0.1:3000/a/callback",
        "http://127.0.0.1:3000/a/../callback",
        "http://127.0.0.1:3000/%63allback",
        "http://127.0.0.1:3000/callback?a=b",
        "http://127.0.0.1:3000/callback?",
        "http://127.0.0.1:3000/callback#a",
        "http://127.0.0.1:3000/callback#",
        "http://127.0.0.1:3000/callback\n",
        " http://127.0.0.1:3000/callback",
        "http://127.0.0.1:30\t00/callback",
        "http://user@127.0.0.1:3000/callback",
        "http://user:1@localhost:3000/callback",
        "http://localhost@evil.org/callback",
        "http://localhost:1@evil.org/callback",
        "http://localhost:1@evil.org:3000/callback",
        "http://localhost:3000@evil.org:3000/callback",
        "http://127.0.0.1:3000\\@evil.org/callback",
        "http://evil.org\\@127.0.0.1:3000/callback",
        "http://evil.org#@127.0.0.1:3000/callback",
        "http://evil.org/http://127.0.0.1:3000/callback",
        "http:\\\\127.0.0.1:3000\\callback",
        "http://127.0.0.1.evil.org:3000/callback",
        "http://localhost.evil.org:3000/callback",
        "http://localhost.:3000/callback",
        "http://localhost%2eevil.org:3000/callback",
        "http://%6cocalhost:3000/callback",
        "http://0.0.0.0:3000/callback",
        "http://127.0.0.2:3000/callback",
        "http://127.1:3000/callback",
        "http://2130706433:3000/callback",
        "http://::1:3000/callback",
        "http://[::]:3000/callback",
        "http://[0:0:0:0:0:0:0:1]:3000/callback",
        "http://[::ffff:127.0.0.1]:3000/callback",
        "http://evil.org:3000/callback",
        "//127.0.0.1:3000/callback",
        "javascript:alert(1)//:3000/callback",
        "custom://127.0.0.1:3000/callback",
        `${CLIENT_REDIRECT}`,
    ]) {
        it(`does not redirect to ${JSON.stringify(address)}`, async () => {
            const { status, url, json } = await authorize({ redirect_uri: address });
            assert.equal(status, 400);
            assert.equal(url, undefined);
            assert.match(json.error_description, /Redirect URL not allowed/);
        });
    }

    it("does not accept several addresses", async () => {
        const query = new URLSearchParams({
            client_id: "gropius-native-client",
            scope: "backend",
            code_challenge: "c".repeat(43),
            code_challenge_method: "S256",
            response_type: "code",
        });
        for (const more of [`redirect_uri[]=${redirect}`, `redirect_uri=${redirect}&redirect_uri=${redirect}`]) {
            assert.equal((await browser.request(`/auth/oauth/authorize?${query}&${more}`)).status, 400);
        }
    });

    it("needs PKCE with S256, and gets no other scope", async () => {
        for (const changes of [
            { code_challenge: "" },
            { code_challenge_method: "plain" },
            { code_challenge_method: "" },
            { scope: "backend login" },
            { scope: "login" },
        ] as Record<string, string>[]) {
            const { status, url } = await authorize(changes);
            assert.equal(status, 400);
            assert.equal(url, undefined);
        }
    });

    it("asks a logged in user each time, and does not collect the consents in the session", async () => {
        await browser.login("alice");
        for (let attempt = 0; attempt < 2; attempt++) {
            assert.equal((await authorize()).url.pathname, "/auth/flow/prompt");
            assert.ok((await answerPrompt(true)).searchParams.get("code"));
        }
        browser.editSession((session) => assert.deepEqual(session.consents, []));
        assert.ok(await browser.silentLogin(), "the Gropius frontend still needs no consent");
    });

    it("tells the program that the user rejected", async () => {
        await browser.login("alice");
        await authorize();
        const url = await answerPrompt(false);
        assert.equal(url.origin + url.pathname, redirect);
        assert.equal(url.searchParams.get("error"), "access_denied");
        assert.equal(url.searchParams.get("state"), "program-state");
        assert.equal(url.searchParams.get("code"), null);
        assert.equal((await authorize()).url.pathname, "/auth/flow/prompt");
    });

    it("binds the code to the exact address, including the port", async () => {
        await browser.login("alice");
        for (const other of ["http://127.0.0.1:49153/callback", "http://localhost:49152/callback"]) {
            await authorize();
            const code = (await answerPrompt(true)).searchParams.get("code");
            const { status, json } = await redeem(code, other);
            assert.equal(status, 400);
            assert.equal(json.error, "invalid_grant");
        }
    });

    it("leaves the addresses of the other clients exact", async () => {
        const client = await dataSource.manager.save(
            Object.assign(new AuthClient(), {
                name: "Database client",
                redirectUrls: ["http://127.0.0.1/callback"],
                clientSecrets: [],
                isValid: true,
                requiresSecret: false,
                validScopes: ["backend"],
            }),
        );
        for (const client_id of [client.id, "gropius-auth-client", "login-auth-client"]) {
            assert.equal((await authorize({ client_id })).status, 400);
        }
        const allowed = await authorize({ client_id: client.id, redirect_uri: "http://127.0.0.1/callback" });
        assert.equal(allowed.url.pathname, "/auth/flow/login");
        await browser.passwordLogin("alice");
        assert.ok((await answerPrompt(true)).searchParams.get("code"));
        const again = await authorize({ client_id: client.id, redirect_uri: "http://127.0.0.1/callback" });
        assert.ok(again.url.searchParams.get("code"), "its consent is remembered");
    });

    it("does not let other pages embed an answer", async () => {
        for (const path of ["/auth/oauth/authorize", "/auth/api/internal/auth/csrf", "/auth/flow/device"]) {
            const { headers } = await fetch(new URL(path, baseUrl));
            assert.equal(headers.get("content-security-policy"), "frame-ancestors 'none'");
            assert.equal(headers.get("x-frame-options"), "DENY");
            assert.equal(headers.get("referrer-policy"), "same-origin");
        }
    });
});

describe("sign-in with a code (device flow)", () => {
    const program = new Browser();
    const all = { clientId: "gropius-native-client" };

    async function start(body: Record<string, string> = {}) {
        const request = { client_id: "gropius-native-client", scope: "backend", ...body };
        return program.request("/auth/oauth/device_authorization", request);
    }

    /** Asks for the tokens, as if the program had waited long enough */
    async function poll(deviceCode: string, clientId = "gropius-native-client") {
        await dataSource.manager.update(DeviceAuthorization, all, { lastPolled: null });
        return pollNow(deviceCode, clientId);
    }

    async function pollNow(deviceCode: string, clientId = "gropius-native-client") {
        const { status, json } = await program.request("/auth/oauth/token", {
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            client_id: clientId,
            device_code: deviceCode,
        });
        return status === 201 ? "tokens" : (json.error as string);
    }

    async function post(browser: Browser, path: "lookup" | "decision", body: object, csrf?: string) {
        const token = csrf ?? (await browser.tokens()).csrf;
        const response = await fetch(new URL(`/auth/api/internal/auth/device/${path}`, baseUrl), {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Cookie: [...browser.cookies].map(([name, value]) => `${name}=${value}`).join("; "),
                "x-csrf-token": token,
            },
            body: JSON.stringify(body),
        });
        return { status: response.status, json: (await response.json()) as any };
    }

    async function loggedIn(username: string) {
        const browser = new Browser();
        await browser.login(username);
        return browser;
    }

    it("issues tokens once after the user approved", async () => {
        const { status, json: started } = await start();
        assert.equal(status, 200);
        assert.match(started.user_code, /^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
        assert.equal(started.verification_uri, `${ENV.GROPIUS_ENDPOINT}/auth/flow/device`);
        assert.equal(started.verification_uri_complete, `${started.verification_uri}?user_code=${started.user_code}`);
        assert.equal(await poll(started.device_code), "authorization_pending");

        const alice = await loggedIn("alice");
        const typed = started.user_code.toLowerCase().replace("-", " ");
        const { json: shown } = await post(alice, "lookup", { user_code: typed });
        assert.deepEqual(shown, {
            userCode: started.user_code,
            clientName: "a program outside the browser",
            username: "alice",
        });
        assert.equal(await poll(started.device_code), "authorization_pending", "looking it up approves nothing");
        assert.equal((await post(alice, "decision", { user_code: typed, approved: true })).status, 200);

        const { json: tokens } = await program.request("/auth/oauth/token", {
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            client_id: "gropius-native-client",
            device_code: started.device_code,
        });
        // the poll before was just now
        assert.equal(tokens.error, "slow_down");
        await dataSource.manager.update(DeviceAuthorization, all, { lastPolled: null });
        const results = await Promise.all([pollNow(started.device_code), pollNow(started.device_code)]);
        assert.equal(results.filter((result) => result === "tokens").length, 1);
        assert.equal(await poll(started.device_code), "invalid_grant");
        assert.equal((await post(alice, "lookup", { user_code: typed })).status, 404);
    });

    it("issues refresh tokens like the other flows", async () => {
        const { json: started } = await start();
        await post(await loggedIn("alice"), "decision", { user_code: started.user_code, approved: true });
        const { json: tokens } = await program.request("/auth/oauth/token", {
            grant_type: "urn:ietf:params:oauth:grant-type:device_code",
            client_id: "gropius-native-client",
            device_code: started.device_code,
        });
        const refresh = (token: string) =>
            program.request("/auth/oauth/token", {
                grant_type: "refresh_token",
                client_id: "gropius-native-client",
                refresh_token: token,
            });
        const { json: refreshed } = await refresh(tokens.refresh_token);
        assert.ok(refreshed.access_token);
        assert.equal((await refresh(tokens.refresh_token)).json.error, "invalid_grant");
        assert.equal((await refresh(refreshed.refresh_token)).json.error, "invalid_grant");
    });

    it("tells the program that the user rejected", async () => {
        const { json: started } = await start();
        const alice = await loggedIn("alice");
        assert.equal((await post(alice, "decision", { user_code: started.user_code, approved: false })).status, 200);
        assert.equal(await poll(started.device_code), "access_denied");
        const later = await post(alice, "decision", { user_code: started.user_code, approved: true });
        assert.equal(later.status, 404, "the first decision counts");
        assert.equal(await poll(started.device_code), "access_denied");
    });

    it("only takes an explicit approval of a logged in user from the own page", async () => {
        const { json: started } = await start();
        const code = { user_code: started.user_code };
        assert.equal((await post(new Browser(), "decision", { ...code, approved: true })).status, 401);
        assert.equal((await post(new Browser(), "lookup", code)).status, 401);
        const alice = await loggedIn("alice");
        assert.equal((await post(alice, "decision", { ...code, approved: true }, "wrong")).status, 500);
        assert.equal(await poll(started.device_code), "authorization_pending");
        await post(alice, "decision", code);
        assert.equal(await poll(started.device_code), "access_denied");
    });

    it("keeps several attempts apart", async () => {
        const [first, second] = [(await start()).json, (await start()).json];
        await post(await loggedIn("alice"), "decision", { user_code: second.user_code, approved: true });
        assert.equal(await poll(first.device_code), "authorization_pending");
        assert.equal(await poll(second.device_code), "tokens");
    });

    it("lets a program that asks too often wait longer", async () => {
        const { json: started } = await start();
        assert.equal(await pollNow(started.device_code), "authorization_pending");
        assert.equal(await pollNow(started.device_code), "slow_down");
        const sixSecondsAgo = new Date(Date.now() - 6000);
        await dataSource.manager.update(DeviceAuthorization, all, { lastPolled: sixSecondsAgo });
        assert.equal(await pollNow(started.device_code), "slow_down");
    });

    it("forgets expired codes", async () => {
        const { json: started } = await start();
        const expire = (ago: number) =>
            dataSource.manager.update(DeviceAuthorization, all, { expires: new Date(Date.now() - ago) });
        await expire(1000);
        assert.equal(await poll(started.device_code), "expired_token");
        const alice = await loggedIn("alice");
        assert.equal((await post(alice, "decision", { user_code: started.user_code, approved: true })).status, 404);
        await expire(2 * 60 * 60 * 1000);
        await start();
        assert.equal(await dataSource.manager.count(DeviceAuthorization), 1);
        assert.equal(await poll(started.device_code), "invalid_grant");
    });

    it("issues nothing after a logout everywhere", async () => {
        const { json: started } = await start();
        const alice = await loggedIn("alice");
        await post(alice, "decision", { user_code: started.user_code, approved: true });
        await alice.logout("everywhere");
        assert.equal(await poll(started.device_code), "invalid_grant");
    });

    it("is refused to other clients, for other scopes and for codes of others", async () => {
        assert.equal((await start({ client_id: "unknown" })).json.error, "invalid_client");
        assert.equal((await start({ client_id: "gropius-auth-client" })).json.error, "unauthorized_client");
        assert.equal((await start({ scope: "login" })).json.error, "invalid_scope");
        assert.equal((await start({ scope: "" })).json.error, "invalid_scope");
        const { json: started } = await start();
        assert.equal(await poll(started.device_code, "gropius-auth-client"), "unauthorized_client");
        assert.equal(await poll("unknown"), "invalid_grant");
        assert.equal(await poll(""), "invalid_request");
    });

    it("stores no device code", async () => {
        const { json: started } = await start();
        const entries = await dataSource.manager.find(DeviceAuthorization);
        assert.ok(!JSON.stringify(entries).includes(started.device_code));
    });
});
