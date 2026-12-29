// Loads the entities in the order the app does (they import each other; a different order fails)
import "../../model/model.module.js";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { GitlabTokenStrategyService } from "./gitlab-token.service.js";
import { ImsUserFindingService } from "../../backend-services/ims-user-finding.service.js";
import {
    ENCRYPTED_VALUE_PREFIX,
    LOGIN_DATA_ENCRYPTION_KEY_ENV,
    loginDataEncryptionTransformer,
} from "../../util/login-data-encryption.js";
import { TokenCheckError } from "../token-check.js";

/**
 * Unified `gitlab-token` strategy: the upstream iPraktikum behaviour (numeric identity, PRIVATE-TOKEN validation
 * without redirects, POST-form linking, fail-safe validation) and the sync rework (login data encryption, `gitlab_id`).
 * Ported from upstream `test/gitlab-token.test.mjs`, without its legacy credential cases.
 */

const GITLAB = "https://gitlab.example.test";
/** Instance config in the upstream form (no baseUrl) */
const UPSTREAM_INSTANCE = { instanceConfig: { imsTemplatedFieldsFilter: { "gitlab-url": GITLAB } } } as any;

function strategy(onSave: (data: any) => void = () => {}): GitlabTokenStrategyService {
    return new GitlabTokenStrategyService(
        { addStrategy() {} } as any,
        {} as any,
        {
            async save(loginData: any) {
                onSave(loginData);
                return loginData;
            },
            findForStrategyWithDataContaining: async () => [],
        } as any,
    );
}

const savedEnv: Record<string, string | undefined> = {};
const previousFetch = globalThis.fetch;

beforeEach(() => {
    for (const name of [LOGIN_DATA_ENCRYPTION_KEY_ENV]) {
        savedEnv[name] = process.env[name];
        delete process.env[name];
    }
});

afterEach(() => {
    for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
            delete process.env[name];
        } else {
            process.env[name] = value;
        }
    }
    globalThis.fetch = previousFetch;
});

describe("gitlab-token: IMSUser creation", () => {
    it("numeric identities produce a string display name when creating an IMS user", async () => {
        const service = new ImsUserFindingService(
            {
                async request(_query, { input }) {
                    assert.equal(input.displayName, "42");
                    assert.deepEqual(input.templatedFields, [{ name: "numeric-id", value: 42 }]);
                    return { createIMSUser: { imsUser: { id: "created-user" } } };
                },
            } as any,
            {
                getStrategyByName() {
                    return {
                        getImsUserTemplatedValuesForLoginData() {
                            return { "numeric-id": 42 };
                        },
                    };
                },
            } as any,
            {} as any,
            {} as any,
            {} as any,
        );
        const id = await service.createNewImsUserInBackendForLoginDataAndIms(
            { strategyInstance: Promise.resolve({ type: "gitlab-token" }) } as any,
            "test-ims",
        );
        assert.equal(id, "created-user");
    });

    it("creates the IMSUser with gitlab_id", async () => {
        const gitlabToken = strategy();
        const inputs: any[] = [];
        const service = new ImsUserFindingService(
            {
                async request(_query, { input }) {
                    inputs.push(input);
                    return { createIMSUser: { imsUser: { id: `created-${inputs.length}` } } };
                },
            } as any,
            { getStrategyByName: () => gitlabToken } as any,
            {} as any,
            {} as any,
            {} as any,
        );
        const loginData = {
            data: { gitlab_id: "42", username: "student", displayName: "Student" },
            strategyInstance: Promise.resolve({ type: "gitlab-token" }),
        } as any;
        await service.createNewImsUserInBackendForLoginDataAndIms(loginData, "ims-gl");
        assert.deepEqual(inputs[0].templatedFields, [{ name: "gitlab_id", value: "42" }]);
        assert.equal(inputs[0].username, "student");
        assert.equal(inputs[0].displayName, "Student");
    });

    it("matches login data by gitlab_id", () => {
        const gitlabToken = strategy();
        assert.deepEqual(gitlabToken.getLoginDataDataForImsUserTemplatedFields({ gitlab_id: "42" }), {
            gitlab_id: "42",
        });
        assert.deepEqual(gitlabToken.getLoginDataDataForImsUserTemplatedFields({ gitlab_id: 42 }), { gitlab_id: "42" });
    });
});

describe("gitlab-token: tokens at rest", () => {
    it("stores the PAT only encrypted with the login data encryption and rejects tampering", () => {
        process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV] = randomBytes(32).toString("base64");
        const stored: any = loginDataEncryptionTransformer.to({
            gitlab_id: "42",
            token: "fixture-token",
        });
        assert.ok(stored.token.startsWith(ENCRYPTED_VALUE_PREFIX));
        assert.ok(!JSON.stringify(stored).includes("fixture-token"));
        assert.equal(loginDataEncryptionTransformer.from(stored).token, "fixture-token");
        const raw = Buffer.from(stored.token.slice(ENCRYPTED_VALUE_PREFIX.length), "base64");
        raw[raw.length - 1] ^= 1;
        const tampered = { ...stored, token: ENCRYPTED_VALUE_PREFIX + raw.toString("base64") };
        assert.equal(loginDataEncryptionTransformer.from(tampered).token, undefined);
    });
});

describe("gitlab-token: linking", () => {
    it("GitLab credential linking and token rotation use numeric identity", async () => {
        let saved = 0;
        const gitlabToken = strategy(() => saved++);
        let userId = 42;
        globalThis.fetch = async (url: any, options: any) => {
            assert.equal(url, `${GITLAB}/api/v4/user`);
            assert.equal(options.redirect, "error");
            assert.equal(options.headers["PRIVATE-TOKEN"], "fixture-token");
            assert.equal(options.headers["Authorization"], undefined);
            return Response.json({ id: userId, username: "student", name: "Student" });
        };
        const queryAuth = await gitlabToken.performAuth(
            UPSTREAM_INSTANCE,
            undefined,
            { query: { token: "fixture-token" } },
            {},
        );
        assert.equal(queryAuth.result, null, "credentials in URL parameters must not authenticate");
        const auth = await gitlabToken.performAuth(
            UPSTREAM_INSTANCE,
            undefined,
            { body: { token: "fixture-token" } },
            {},
        );
        const data: any = { data: auth.result.dataUserLoginData, strategyInstance: Promise.resolve(UPSTREAM_INSTANCE) };
        assert.equal(data.data.gitlab_id, "42");
        assert.deepEqual(gitlabToken.getImsUserTemplatedValuesForLoginData(data), {
            gitlab_id: "42",
            username: "student",
            displayName: "Student",
            email: undefined,
        });
        assert.equal((await gitlabToken.getSyncDataForLoginData(data)).token, "fixture-token");
        await gitlabToken.handleAction(data, "update-token", { token: "fixture-token" });
        assert.equal(saved, 1);
        userId = 99;
        await assert.rejects(
            gitlabToken.handleAction(data, "update-token", { token: "fixture-token" }),
            /another GitLab account/,
        );
        assert.equal(saved, 1);
    });

    it("GitLab validation fails safely without replacing credentials when the instance is unavailable", async () => {
        let saves = 0;
        const gitlabToken = strategy(() => saves++);
        const original = { gitlab_id: "42", token: "existing-credential" };
        const data: any = { data: original, strategyInstance: Promise.resolve(UPSTREAM_INSTANCE) };
        for (const response of [
            async () => {
                throw new TypeError("Network unavailable");
            },
            async () => {
                // fetch with redirect: "error"
                throw new TypeError("unexpected redirect");
            },
            async () => new Response("not JSON"),
        ]) {
            globalThis.fetch = response as any;
            const body = { token: "fixture-token" };
            await assert.rejects(gitlabToken.performAuth(UPSTREAM_INSTANCE, undefined, { body }, {}), TokenCheckError);
            await assert.rejects(gitlabToken.handleAction(data, "update-token", body), TokenCheckError);
            assert.equal(data.data, original);
        }
        for (const response of [
            async () => Response.json(null),
            async () => Response.json({ id: "42", username: "student" }),
            async () => Response.json({ id: 42 }),
            async () => new Response(null, { status: 401 }),
        ]) {
            globalThis.fetch = response as any;
            const auth = await gitlabToken.performAuth(
                UPSTREAM_INSTANCE,
                undefined,
                { body: { token: "fixture-token" } },
                {},
            );
            assert.equal(auth.result, null);
            await assert.rejects(
                gitlabToken.handleAction(data, "update-token", { token: "fixture-token" }),
                /Token invalid/,
            );
            assert.equal(data.data, original);
        }
        assert.equal(saves, 0);
    });
});
