// Loads the entities in the order the app does (they import each other; a different order fails)
import "../../model/model.module.js";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { TypeOrmModule } from "@nestjs/typeorm";
import { DataSource } from "typeorm";
import { StrategyInstance } from "../../model/postgres/StrategyInstance.entity.js";
import { StrategiesService } from "../../model/services/strategies.service.js";
import { StrategyInstanceService } from "../../model/services/strategy-instance.service.js";
import { GiteaStrategyService } from "../../strategies/gitea/gitea.service.js";
import { GithubStrategyService } from "../../strategies/github/github.service.js";
import { GitlabStrategyService } from "../../strategies/gitlab/gitlab.service.js";
import { JiraTokenCloudStrategyService } from "../../strategies/jira-token-cloud/jira-token-cloud.service.js";
// eslint-disable-next-line max-len
import { JiraTokenDatacenterStrategyService } from "../../strategies/jira-token-datacenter/jira-token-datacenter.service.js";
import { JiraStrategyService } from "../../strategies/jira/jira.service.js";
import { Strategy } from "../../strategies/Strategy.js";
import { CheckLoginServiceAccessTokenGuard } from "../auth/check-login-service-access-token.guard.js";
import { StrategyInstancesController } from "./strategy-instances.controller.js";

/**
 * Editing strategy instances like the admin page does: reads the config over HTTP, and writes all of it back.
 */

const PLACEHOLDER = "**********";
const SECRET = "top-secret-1";
const NEW_SECRET = "top-secret-2";
const URL_FIELDS = { gitlab: "gitlab-url", gitea: "gitea-url", github: "github-url", jira: "jira-url" };

/** A strategy as it could be added later: nested secrets, and it does not say where they are sent */
class NestedStrategy extends Strategy {
    constructor(strategies: StrategiesService, instances: StrategyInstanceService) {
        super("nested", instances, strategies);
    }
    override getCensoredInstanceConfig({ instanceConfig }: StrategyInstance): object {
        return {
            url: instanceConfig["url"],
            oauth: { id: instanceConfig["oauth"].id, secret: PLACEHOLDER },
            keys: instanceConfig["keys"].map(({ name }) => ({ name, key: PLACEHOLDER })),
        };
    }
    async performAuth(): Promise<any> {
        assert.fail();
    }
}

let app: INestApplication;
let baseUrl: string;
let dataSource: DataSource;
/** All answers and everything that was logged */
let output: string;

beforeEach(async () => {
    process.env.GROPIUS_ENDPOINT ??= "https://gropius.example.org";
    const module = await Test.createTestingModule({
        imports: [
            TypeOrmModule.forRoot({
                type: "better-sqlite3",
                database: ":memory:",
                entities: [StrategyInstance],
                synchronize: true,
            }),
        ],
        controllers: [StrategyInstancesController],
        providers: [StrategiesService, StrategyInstanceService],
    })
        .overrideGuard(CheckLoginServiceAccessTokenGuard)
        .useValue({ canActivate: () => true })
        .compile();
    app = module.createNestApplication();
    output = "";
    const record = (...values: any[]) => (output += values.map((value) => inspect(value, { depth: 10 })).join(" "));
    app.useLogger({ log: record, error: record, warn: record, debug: record });
    await app.listen(0, "127.0.0.1");
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    dataSource = app.get(DataSource);

    const strategies = app.get(StrategiesService);
    const instances = app.get(StrategyInstanceService);
    for (const type of [GithubStrategyService, GitlabStrategyService, GiteaStrategyService, JiraStrategyService]) {
        new type(strategies, instances, {} as any, {} as any);
    }
    new JiraTokenCloudStrategyService(strategies, instances, {} as any);
    new JiraTokenDatacenterStrategyService(strategies, instances, {} as any);
    new NestedStrategy(strategies, instances);
});

afterEach(async () => {
    await app.close();
    assert.doesNotMatch(output, /top-secret/, "no answer and no log contains a secret");
});

async function request(method: string, path: string, body?: object): Promise<{ status: number; json: any }> {
    const response = await fetch(`${baseUrl}/strategy-instance${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body && JSON.stringify(body),
    });
    const text = await response.text();
    output += text;
    return { status: response.status, json: JSON.parse(text) };
}

async function create(type: string, instanceConfig: object): Promise<string> {
    const { status, json } = await request("POST", "", { type, name: type, instanceConfig });
    assert.equal(status, 201, json.message);
    return json.id;
}

async function stored(id: string): Promise<any> {
    return (await dataSource.manager.findOneByOrFail(StrategyInstance, { id })).instanceConfig;
}

/** An instance as another version left it in the database */
async function store(type: string, instanceConfig: object): Promise<string> {
    const instance = Object.assign(new StrategyInstance(type), {
        name: type,
        instanceConfig,
        isLoginActive: true,
        isSelfRegisterActive: true,
        isSyncActive: true,
        doesImplicitRegister: false,
    });
    return (await dataSource.manager.save(instance)).id;
}

/** Reads the config, changes it and writes all of it back */
async function edit(id: string, change: (config: any) => void) {
    const { instanceConfig } = (await request("GET", `/${id}`)).json;
    change(instanceConfig);
    return request("PUT", `/${id}`, { name: "edited", instanceConfig });
}

async function assertRefused(id: string, change: (config: any) => void, message: RegExp) {
    const before = await stored(id);
    const { status, json } = await edit(id, change);
    assert.equal(status, 400);
    assert.match(json.message, message);
    assert.deepEqual(await stored(id), before);
}

const CREDENTIALS = { clientId: "client", clientSecret: SECRET };

for (const type of ["github", "gitlab", "gitea", "jira"]) {
    describe(`the client secret of ${type}`, () => {
        let id: string;
        beforeEach(async () => {
            id = await create(type, { baseUrl: "https://ims.example.org", ...CREDENTIALS });
        });

        it("is kept if another field is changed", async () => {
            const before = await stored(id);
            assert.equal(before.clientSecret, SECRET);
            const { status, json } = await edit(id, (config) => {
                assert.equal(config.clientSecret, PLACEHOLDER);
                config.clientId = "other";
            });
            assert.equal(status, 200, json.message);
            const after = await stored(id);
            // the fields that are not set are null now
            const isSet = ([, value]: [string, unknown]) => value !== null && value !== undefined;
            const set = (config: object) => Object.fromEntries(Object.entries(config).filter(isSet));
            assert.deepEqual(set(after), { ...set(before), clientId: "other" });
        });

        it("is kept if it is missing", async () => {
            for (const value of [undefined, null, ""]) {
                assert.equal((await edit(id, (config) => (config.clientSecret = value))).status, 200);
                assert.equal((await stored(id)).clientSecret, SECRET);
            }
        });

        it("can be changed", async () => {
            assert.equal((await edit(id, (config) => (config.clientSecret = NEW_SECRET))).status, 200);
            assert.equal((await stored(id)).clientSecret, NEW_SECRET);
        });

        it("is not sent to another origin without entering it again", async () => {
            const changes = ["https://other.example.org", "http://ims.example.org", "https://ims.example.org:8443"].map(
                (origin) => (config: any) => {
                    if (type != "jira") {
                        config.baseUrl = origin;
                        config.imsTemplatedFieldsFilter[URL_FIELDS[type]] = origin;
                    } else {
                        config.tokenUrl = `${origin}/token`;
                    }
                },
            );
            changes.push((config) => (config.tokenUrl = "https://other.example.org/token"));
            for (const change of changes) {
                await assertRefused(id, change, /clientSecret.*another address.*again/);
                const withoutSecret = (config: any) => {
                    change(config);
                    delete config.clientSecret;
                };
                await assertRefused(id, withoutSecret, /clientSecret.*another address.*again/);
            }
            const { status } = await edit(id, (config) => {
                changes[0](config);
                config.clientSecret = NEW_SECRET;
            });
            assert.equal(status, 200);
            assert.equal((await stored(id)).clientSecret, NEW_SECRET);
        });

        it("is kept if another address of the same origin is used", async () => {
            const { tokenUrl } = await stored(id);
            const path = `${new URL(tokenUrl ?? "https://ims.example.org").origin}/other/token`;
            const { status, json } = await edit(id, (config) => (config.tokenUrl = path));
            assert.equal(status, 200, json.message);
            assert.equal((await stored(id)).clientSecret, SECRET);
        });

        it("cannot be the placeholder", async () => {
            const instanceConfig = { baseUrl: "https://ims.example.org", clientId: "c", clientSecret: PLACEHOLDER };
            const { status, json } = await request("POST", "", { type, name: "new", instanceConfig });
            assert.equal(status, 400);
            assert.match(json.message, /clientSecret.*placeholder/);
            assert.equal(await dataSource.manager.count(StrategyInstance), 1);
        });

        it("has to be entered again if the placeholder was stored", async () => {
            const broken = await store(type, { ...(await stored(id)), clientSecret: PLACEHOLDER });
            await assertRefused(broken, (config) => (config.clientId = "x"), /clientSecret.*placeholder/);
            // everything but the config can still be changed
            assert.equal((await request("PUT", `/${broken}`, { name: "renamed" })).status, 200);
            assert.equal((await edit(broken, (config) => (config.clientSecret = NEW_SECRET))).status, 200);
            assert.equal((await stored(broken)).clientSecret, NEW_SECRET);
        });
    });
}

it("the client secret of jira is kept if the site changes, as it is only sent to Atlassian", async () => {
    const id = await create("jira", { baseUrl: "https://acme.atlassian.net", ...CREDENTIALS });
    const { status } = await edit(id, (config) => {
        config.baseUrl = "https://other.atlassian.net";
        config.imsTemplatedFieldsFilter["jira-url"] = "https://other.atlassian.net";
    });
    assert.equal(status, 200);
    assert.equal((await stored(id)).clientSecret, SECRET);
});

describe("nested secrets", () => {
    const config = {
        url: "https://ims.example.org/a",
        oauth: { id: "o", secret: SECRET },
        keys: [
            { name: "a", key: "top-secret-a" },
            { name: "b", key: "top-secret-b" },
        ],
    };
    let id: string;
    beforeEach(async () => {
        id = await create("nested", config);
    });

    it("are kept, changed, and bound to the origin", async () => {
        assert.equal((await edit(id, (edited) => (edited.oauth.id = "p"))).status, 200);
        assert.deepEqual(await stored(id), { ...config, oauth: { id: "p", secret: SECRET } });
        assert.equal((await edit(id, (edited) => delete edited.oauth.secret)).status, 200);
        assert.equal((await stored(id)).oauth.secret, SECRET);
        assert.equal((await edit(id, (edited) => (edited.oauth.secret = NEW_SECRET))).status, 200);
        assert.equal((await stored(id)).oauth.secret, NEW_SECRET);
        await assertRefused(id, (edited) => (edited.url = "https://evil.example.org/a"), /oauth\.secret.*again/);
    });

    it("in a list are never given to another entry", async () => {
        await assertRefused(id, (edited) => edited.keys.reverse(), /keys\.0\.key.*placeholder/);
        await assertRefused(id, (edited) => edited.keys.shift(), /keys\.0\.key.*placeholder/);
    });
});

describe("a Jira instance of an earlier version (root-url)", () => {
    const OLD = "https://jira.example.org";
    for (const type of ["jira", "jira-token-cloud", "jira-token-datacenter"]) {
        const credentials =
            type == "jira" ? { ...CREDENTIALS, tokenUrl: "https://auth.atlassian.com/oauth/token" } : {};
        const filterAfter = async (storedFilter: object, storedConfig: object, change: (config: any) => void) => {
            const id = await store(type, { ...credentials, ...storedConfig, imsTemplatedFieldsFilter: storedFilter });
            const { status, json } = await edit(id, change);
            assert.equal(status, 200, json.message);
            return (await stored(id)).imsTemplatedFieldsFilter;
        };

        it(`${type}: loses root-url when baseUrl is set`, async () => {
            for (const baseUrl of [OLD, "https://moved.example.org"]) {
                const setBaseUrl = (config: any) => (config.baseUrl = baseUrl);
                assert.deepEqual(await filterAfter({ "root-url": OLD }, {}, setBaseUrl), { "jira-url": baseUrl });
                assert.deepEqual(await filterAfter({ "root-url": OLD, name: "Jira" }, {}, setBaseUrl), {
                    name: "Jira",
                    "jira-url": baseUrl,
                });
            }
        });

        it(`${type}: loses it with the next change if baseUrl was set before`, async () => {
            const filter = { "root-url": `${OLD}/`, "jira-url": OLD };
            const rename = (config: any) => (config.imsTemplateNames = ["Jira"]);
            assert.deepEqual(await filterAfter(filter, { baseUrl: OLD }, rename), { "jira-url": OLD });
        });

        it(`${type}: keeps a root-url that was set on purpose`, async () => {
            const add = (config: any) => (config.imsTemplatedFieldsFilter["root-url"] = OLD);
            const filter = { "jira-url": OLD, name: "Jira" };
            assert.deepEqual(await filterAfter(filter, { baseUrl: OLD }, add), { ...filter, "root-url": OLD });
            const other = { "jira-url": OLD, "root-url": "https://something.example.org" };
            const rename = (config: any) => (config.imsTemplateNames = ["Jira"]);
            assert.deepEqual(await filterAfter(other, { baseUrl: OLD }, rename), other);
            const id = await create(type, { baseUrl: OLD, imsTemplatedFieldsFilter: { "root-url": OLD } });
            assert.deepEqual((await stored(id)).imsTemplatedFieldsFilter, { "jira-url": OLD, "root-url": OLD });
        });
    }
});
