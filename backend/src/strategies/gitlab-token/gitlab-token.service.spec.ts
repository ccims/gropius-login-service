// Loads the entities in the order the app does (they import each other; a different order fails)
import "../../model/model.module.js";
import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { GitlabTokenStrategyService } from "./gitlab-token.service.js";
import { LEGACY_GITLAB_TOKEN_KEY_ENV, openLegacyGitlabToken } from "./legacy-token-vault.js";
import { ImsUserFindingService } from "../../backend-services/ims-user-finding.service.js";
import {
    ENCRYPTED_VALUE_PREFIX,
    LOGIN_DATA_ENCRYPTION_KEY_ENV,
    loginDataEncryptionTransformer,
} from "../../util/login-data-encryption.js";

/**
 * Unified `gitlab-token` strategy: the upstream iPraktikum behaviour (numeric identity, PRIVATE-TOKEN validation
 * without redirects, POST-form linking, fail-safe validation) and the sync rework (login data encryption, `gitlab_id`).
 * Ported from upstream `test/gitlab-token.test.mjs`.
 */

const GITLAB = "https://gitlab.example.test";
/** Instance config as stored by the upstream iPraktikum setup (no baseUrl) */
const LEGACY_INSTANCE = { instanceConfig: { imsTemplatedFieldsFilter: { "gitlab-url": GITLAB } } } as any;

/** Seals a token like the former upstream `token-vault.ts` (`v1:iv:tag:ciphertext`, AES-256-GCM, no AAD) */
function sealLegacy(token: string, key: Buffer): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
    return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), encrypted.toString("base64")].join(
        ":",
    );
}

function strategy(onSave: (data: any) => void = () => {}): GitlabTokenStrategyService {
    return new GitlabTokenStrategyService(
        { addStrategy() {} } as any,
        {} as any,
        {
            async save(loginData: any) {
                onSave(loginData);
                return loginData;
            },
        } as any,
    );
}

const savedEnv: Record<string, string | undefined> = {};
const previousFetch = globalThis.fetch;

beforeEach(() => {
    for (const name of [LEGACY_GITLAB_TOKEN_KEY_ENV, LOGIN_DATA_ENCRYPTION_KEY_ENV]) {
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
    it("numeric GitLab identities produce a string display name when creating an IMS user", async () => {
        const service = new ImsUserFindingService(
            {
                async request(_query, { input }) {
                    assert.equal(input.displayName, "42");
                    assert.deepEqual(input.templatedFields, [{ name: "gitlab-user-id", value: 42 }]);
                    return { createIMSUser: { imsUser: { id: "created-user" } } };
                },
            } as any,
            {
                getStrategyByName() {
                    return {
                        getImsUserTemplatedValuesForLoginData() {
                            return { "gitlab-user-id": 42 };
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

    it("creates the IMSUser with the id field of the IMSUser template of the IMS", async () => {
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
            data: { gitlab_id: "42", gitlabUserId: 42, username: "student", displayName: "Student" },
            strategyInstance: Promise.resolve({ type: "gitlab-token" }),
        } as any;
        // iPraktikum template: gitlab-user-id (int32)
        await service.createNewImsUserInBackendForLoginDataAndIms(loginData, "ims-ipr", ["gitlab-user-id"]);
        // GitLab template of the sync engines: gitlab_id (string)
        await service.createNewImsUserInBackendForLoginDataAndIms(loginData, "ims-gl", ["gitlab_id"]);
        // unknown template: the sync engine convention
        await service.createNewImsUserInBackendForLoginDataAndIms(loginData, "ims-x");
        assert.deepEqual(inputs[0].templatedFields, [{ name: "gitlab-user-id", value: 42 }]);
        assert.deepEqual(inputs[1].templatedFields, [{ name: "gitlab_id", value: "42" }]);
        assert.deepEqual(inputs[2].templatedFields, [{ name: "gitlab_id", value: "42" }]);
        assert.equal(inputs[0].username, "student");
        assert.equal(inputs[0].displayName, "Student");
    });

    it("searches IMSUsers by either id field (one query, OR filter)", async () => {
        const gitlabToken = strategy();
        let userFilter: any;
        const service = new ImsUserFindingService(
            {
                async request(_query, variables) {
                    userFilter = variables.userFilterInput;
                    return {
                        imss: {
                            nodes: [
                                {
                                    id: "ims-ipr",
                                    templatedFields: [{ name: "gitlab-url", value: GITLAB }],
                                    template: {
                                        imsUserTemplate: { templateFieldSpecifications: [{ name: "gitlab-user-id" }] },
                                    },
                                    users: { nodes: [] },
                                },
                                {
                                    id: "ims-gl",
                                    templatedFields: [{ name: "gitlab-url", value: GITLAB }],
                                    users: { nodes: [{ id: "imsuser-gl" }] },
                                },
                            ],
                        },
                    };
                },
            } as any,
            { getStrategyByName: () => gitlabToken } as any,
            {} as any,
            {} as any,
            {} as any,
        );
        const result = await service.findImsUserIdsForLoginData({
            data: { gitlabUserId: 42, username: "student", encryptedToken: "legacy" },
            strategyInstance: Promise.resolve({ type: "gitlab-token", ...LEGACY_INSTANCE }),
        } as any);
        assert.deepEqual(userFilter, {
            or: [
                { templatedFields: [{ name: "gitlab_id", value: "42" }] },
                { templatedFields: [{ name: "gitlab-user-id", value: 42 }] },
            ],
        });
        assert.deepEqual(result.imsUserIds, ["imsuser-gl"]);
        assert.deepEqual(result.imssWithoutImsUsers, [{ id: "ims-ipr", imsUserTemplateFields: ["gitlab-user-id"] }]);
    });

    it("matches login data by numeric id from either IMSUser field, current and legacy keys", () => {
        const gitlabToken = strategy();
        const expected = [{ gitlab_id: "42" }, { gitlabUserId: 42 }];
        assert.deepEqual(gitlabToken.getLoginDataDataForImsUserTemplatedFields({ "gitlab-user-id": 42 }), expected);
        assert.deepEqual(gitlabToken.getLoginDataDataForImsUserTemplatedFields({ gitlab_id: "42" }), expected);
        // no id: matches nothing (never `data @> {}`)
        assert.deepEqual(gitlabToken.getLoginDataDataForImsUserTemplatedFields({ username: "student" }), []);
    });
});

describe("gitlab-token: tokens at rest", () => {
    it("stores the PAT only encrypted with the login data encryption and rejects tampering", () => {
        process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV] = randomBytes(32).toString("base64");
        const stored: any = loginDataEncryptionTransformer.to({
            gitlab_id: "42",
            gitlabUserId: 42,
            token: "fixture-token",
        });
        assert.ok(stored.token.startsWith(ENCRYPTED_VALUE_PREFIX));
        assert.ok(!JSON.stringify(stored).includes("fixture-token"));
        assert.equal(loginDataEncryptionTransformer.from(stored).token, "fixture-token");
        const raw = Buffer.from(stored.token.slice(ENCRYPTED_VALUE_PREFIX.length), "base64");
        raw[raw.length - 1] ^= 1;
        assert.throws(() =>
            loginDataEncryptionTransformer.from({ ...stored, token: ENCRYPTED_VALUE_PREFIX + raw.toString("base64") }),
        );
    });

    it("reads legacy GitLab credentials with the legacy key and rejects tampering or a missing key", () => {
        const key = randomBytes(32);
        const sealed = sealLegacy("fixture-token", key);
        assert.ok(!sealed.includes("fixture-token"));
        assert.throws(() => openLegacyGitlabToken(sealed), /GROPIUS_GITLAB_TOKEN_ENCRYPTION_KEY/);
        process.env[LEGACY_GITLAB_TOKEN_KEY_ENV] = key.toString("base64");
        assert.equal(openLegacyGitlabToken(sealed), "fixture-token");
        const parts = sealed.split(":");
        parts[3] = Buffer.from("tampered").toString("base64");
        assert.throws(() => openLegacyGitlabToken(parts.join(":")));
        process.env[LEGACY_GITLAB_TOKEN_KEY_ENV] = randomBytes(32).toString("base64");
        assert.throws(() => openLegacyGitlabToken(sealed));
    });

    it("hands out a legacy token and re-encrypts it with the login data encryption", async () => {
        const legacyKey = randomBytes(32);
        process.env[LEGACY_GITLAB_TOKEN_KEY_ENV] = legacyKey.toString("base64");
        process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV] = randomBytes(32).toString("base64");
        const saved: any[] = [];
        const gitlabToken = strategy((loginData) => saved.push(loginDataEncryptionTransformer.to(loginData.data)));
        const loginData: any = {
            id: "ld-legacy",
            data: { gitlabUserId: 42, username: "bot", encryptedToken: sealLegacy("legacy-token", legacyKey) },
        };
        assert.deepEqual(await gitlabToken.getSyncDataForLoginData(loginData), { token: "legacy-token", type: "PAT" });
        assert.equal(saved.length, 1);
        assert.equal(saved[0].encryptedToken, undefined);
        assert.ok(saved[0].token.startsWith(ENCRYPTED_VALUE_PREFIX));
        assert.equal(saved[0].gitlab_id, "42");
        assert.equal(saved[0].gitlabUserId, 42);
        assert.equal(loginDataEncryptionTransformer.from(saved[0]).token, "legacy-token");
        // the legacy key is no longer needed
        delete process.env[LEGACY_GITLAB_TOKEN_KEY_ENV];
        assert.equal((await gitlabToken.getSyncDataForLoginData(loginData)).token, "legacy-token");
        assert.equal(saved.length, 1);
    });

    it("keeps a legacy token encrypted without login data key, fails closed without legacy key", async () => {
        const legacyKey = randomBytes(32);
        let saves = 0;
        const gitlabToken = strategy(() => saves++);
        const loginData: any = {
            data: { gitlabUserId: 42, username: "bot", encryptedToken: sealLegacy("legacy-token", legacyKey) },
        };
        await assert.rejects(gitlabToken.getSyncDataForLoginData(loginData));
        process.env[LEGACY_GITLAB_TOKEN_KEY_ENV] = legacyKey.toString("base64");
        assert.equal((await gitlabToken.getSyncDataForLoginData(loginData)).token, "legacy-token");
        assert.equal(saves, 0);
        assert.ok(loginData.data.encryptedToken);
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
            LEGACY_INSTANCE,
            undefined,
            { query: { token: "fixture-token" } },
            {},
        );
        assert.equal(queryAuth.result, null, "credentials in URL parameters must not authenticate");
        const auth = await gitlabToken.performAuth(
            LEGACY_INSTANCE,
            undefined,
            { body: { token: "fixture-token" } },
            {},
        );
        const data: any = { data: auth.result.dataUserLoginData, strategyInstance: Promise.resolve(LEGACY_INSTANCE) };
        assert.equal(data.data.gitlab_id, "42");
        assert.equal(data.data.gitlabUserId, 42);
        assert.deepEqual(gitlabToken.getImsUserTemplatedValuesForLoginData(data, ["gitlab-user-id"]), {
            "gitlab-user-id": 42,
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

    it("updating the token of legacy login data replaces the legacy credential", async () => {
        const saved: any[] = [];
        const gitlabToken = strategy((loginData) => saved.push(loginData.data));
        globalThis.fetch = async () => Response.json({ id: 42, username: "bot-renamed" });
        const data: any = {
            data: { gitlabUserId: 42, username: "bot", encryptedToken: "v1:legacy" },
            strategyInstance: Promise.resolve(LEGACY_INSTANCE),
        };
        await gitlabToken.handleAction(data, "update-token", { token: "new-token" });
        assert.equal(saved.length, 1);
        assert.equal(saved[0].encryptedToken, undefined);
        assert.equal(saved[0].token, "new-token");
        assert.equal(saved[0].username, "bot-renamed");
        assert.equal(saved[0].gitlab_id, "42");
    });

    it("GitLab validation fails safely without replacing credentials when the instance is unavailable", async () => {
        let saves = 0;
        const gitlabToken = strategy(() => saves++);
        const original = { gitlabUserId: 42, encryptedToken: "existing-credential" };
        const data: any = { data: original, strategyInstance: Promise.resolve(LEGACY_INSTANCE) };
        for (const response of [
            async () => {
                throw new TypeError("Network unavailable");
            },
            async () => {
                // fetch with redirect: "error"
                throw new TypeError("unexpected redirect");
            },
            async () => new Response("not JSON"),
            async () => Response.json(null),
            async () => Response.json({ id: "42", username: "student" }),
            async () => Response.json({ id: 42 }),
            async () => new Response(null, { status: 401 }),
        ]) {
            globalThis.fetch = response as any;
            const auth = await gitlabToken.performAuth(
                LEGACY_INSTANCE,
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
