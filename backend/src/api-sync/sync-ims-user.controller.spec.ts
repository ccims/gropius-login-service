// Loads the entities in the order the app does (they import each other; a different order fails)
import "../model/model.module.js";
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { HttpException } from "@nestjs/common";
import { SyncImsUserController } from "./sync-ims-user.controller.js";
import { ImsUserFindingService } from "../backend-services/ims-user-finding.service.js";
import { StrategiesService } from "../model/services/strategies.service.js";
import { GitlabTokenStrategyService } from "../strategies/gitlab-token/gitlab-token.service.js";
import { checkAndExtendForgeConfig, GITLAB_DESCRIPTOR } from "../strategies/forge/forge-config.js";
import { InstanceConfigError } from "../strategies/token-check.js";
import { LoginDataCipher, UnreadableTokenError } from "../util/login-data-encryption.js";
import { LoginState, UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { StrategyInstance } from "../model/postgres/StrategyInstance.entity.js";

/**
 * Tests of the token handout (T1) and the IMS matching (I1) with the real `gitlab-token` strategy
 * and the real IMSUser finding service; the backend (GraphQL) and the database are faked.
 */

const GOOD_HOST = "https://gitlab.example.org";

function instance(id: string, config: object, isSyncActive = true): StrategyInstance {
    const result = new StrategyInstance("gitlab-token");
    result.id = id;
    result.instanceConfig = checkAndExtendForgeConfig(GITLAB_DESCRIPTOR, { ...config });
    result.isSyncActive = isSyncActive;
    return result;
}

function loginData(id: string, inst: StrategyInstance, userId: string, data: object): UserLoginData {
    const result = new UserLoginData();
    result.id = id;
    result.state = LoginState.VALID;
    result.data = data;
    result.strategyInstance = Promise.resolve(inst);
    result.user = Promise.resolve({ id: userId, neo4jId: `gropius-${userId}` } as any);
    return result;
}

interface FakeIms {
    id: string;
    templatedFields: { name: string; value: any }[];
}

function ims(id: string, fields: Record<string, string>): FakeIms {
    return {
        id,
        templatedFields: Object.entries(fields).map(([name, value]) => ({ name, value })),
    };
}

describe("SyncImsUserController.getIMSToken", () => {
    let instances: StrategyInstance[];
    let allLoginData: UserLoginData[];
    /** IMSUser links of the login service: the login data, an Error (cannot be loaded), or null (no login data) */
    let imsUserLinks: Map<string, UserLoginData | Error | null>;
    let backendImsUsers: Map<string, { ims: FakeIms; gitlabId: string }>;
    let backendDown: boolean;
    /** `${imsId}|${gropiusUserId}` of the users in `IMS.syncOthersAllowedBy`; `null`: backend fails */
    let syncOthersConsents: Set<string> | null;
    let consentQueries: number;
    let controller: SyncImsUserController;
    let findingService: ImsUserFindingService;
    /** The IMS filter of the last login-side search */
    let lastImsFilter: any;

    beforeEach(() => {
        const strategiesService = new StrategiesService();
        const strategyInstanceService = {
            findBy: async ({ type }) => instances.filter((i) => i.type == type),
        } as any;
        const loginDataService = {
            findForStrategyWithDataContaining: async (inst: StrategyInstance, data: object) =>
                allLoginData.filter(
                    (ld) =>
                        ld["_instanceId"] == inst.id &&
                        Object.entries(data).every(([key, value]) => ld.data[key] === value),
                ),
        } as any;
        new GitlabTokenStrategyService(strategiesService, strategyInstanceService, loginDataService);

        // an Error stands for a login data that cannot be loaded
        const loadLinkedLoginData = async (neo4jId: string) => {
            const linked = imsUserLinks.get(neo4jId) ?? null;
            if (linked instanceof Error) {
                throw linked;
            }
            return linked;
        };
        const imsUserService = {
            findOneBy: async ({ neo4jId }) => {
                if (!imsUserLinks.has(neo4jId)) {
                    return null;
                }
                const row = { neo4jId };
                // like TypeORM's lazy relation loader (RelationLoader.setPromise): a derived promise without a
                // rejection handler, so a failed load is also an unhandled rejection
                Object.defineProperty(row, "loginData", {
                    get: () => {
                        const loading = loadLinkedLoginData(neo4jId);
                        loading.then(() => undefined);
                        return loading;
                    },
                });
                return row;
            },
            findLoginDataOfImsUser: loadLinkedLoginData,
        } as any;
        const graphqlService = {
            request: async (document: any, variables: any) => {
                const name = document.definitions.find((d) => d.kind == "OperationDefinition")?.name?.value;
                if (name == "getImsUserDetails") {
                    if (backendDown) {
                        throw new Error("backend down");
                    }
                    const user = backendImsUsers.get(variables.imsUserId);
                    if (!user) {
                        return { node: null };
                    }
                    return {
                        node: {
                            __typename: "IMSUser",
                            id: variables.imsUserId,
                            username: "victim",
                            displayName: "Victim",
                            templatedFields: [{ name: "gitlab_id", value: user.gitlabId }],
                            ims: { ...user.ims, name: "IMS", description: "", template: { id: "t", name: "GitLab" } },
                        },
                    };
                }
                if (name == "getImsSyncOthersConsent") {
                    consentQueries++;
                    if (syncOthersConsents == null) {
                        throw new Error("backend down");
                    }
                    const allowed = syncOthersConsents.has(`${variables.imsId}|${variables.gropiusUserId}`);
                    return { imss: { nodes: allowed ? [{ id: variables.imsId }] : [] } };
                }
                if (name == "getImsUsersAndImsFieldsByTemplatedFieldValues") {
                    // login-side search: URLs are not part of the filter, so all IMSs match it
                    lastImsFilter = variables.imsFilterInput;
                    return {
                        imss: {
                            nodes: [...backendImsUsers.entries()].map(([id, user]) => ({
                                id: user.ims.id,
                                templatedFields: user.ims.templatedFields,
                                users: { nodes: [{ id }] },
                            })),
                        },
                    };
                }
                throw new Error(`Unexpected query ${name}`);
            },
        } as any;
        findingService = new ImsUserFindingService(
            graphqlService,
            strategiesService,
            loginDataService,
            imsUserService,
            {} as any,
        );
        controller = new SyncImsUserController(imsUserService, strategiesService, findingService);

        const goodInstance = instance("inst-good", { baseUrl: GOOD_HOST });
        instances = [goodInstance];
        const victimLoginData = loginData("ld-victim", goodInstance, "user-victim", {
            gitlab_id: "7",
            token: "victim-token",
        });
        victimLoginData["_instanceId"] = goodInstance.id;
        allLoginData = [victimLoginData];
        imsUserLinks = new Map([
            ["imsuser-good", victimLoginData],
            ["imsuser-evil-api", victimLoginData],
        ]);
        syncOthersConsents = new Set(["ims-good|gropius-user-victim", "ims-evil|gropius-user-victim"]);
        consentQueries = 0;
        backendDown = false;
        backendImsUsers = new Map([
            ["imsuser-good", { ims: ims("ims-good", { "gitlab-url": GOOD_HOST }), gitlabId: "7" }],
            [
                "imsuser-evil-api",
                {
                    ims: ims("ims-evil", {
                        "gitlab-url": GOOD_HOST,
                        "gitlab-api-url": "https://attacker.example.com/api/v4",
                    }),
                    gitlabId: "7",
                },
            ],
        ]);
    });

    it("refuses requests without imsId with 400 and token null", async () => {
        for (const imsId of [undefined, "", "  ", ["a", "b"]]) {
            await assert.rejects(
                () => controller.getIMSToken("imsuser-good", imsId),
                (err: any) => {
                    assert.ok(err instanceof HttpException);
                    assert.equal(err.getStatus(), 400);
                    assert.equal((err.getResponse() as any).token, null);
                    return true;
                },
            );
        }
    });

    it("hands out the token for the IMS of the IMSUser", async () => {
        const result = await controller.getIMSToken("imsuser-good", "ims-good");
        assert.equal(result.token, "victim-token");
        assert.equal(result.isImsUserKnown, true);
        assert.equal(result.type, "PAT");
    });

    it("accepts an IMS whose API URL equals the instance API URL in another spelling", async () => {
        backendImsUsers.get("imsuser-good").ims = ims("ims-good", {
            "gitlab-url": GOOD_HOST,
            "gitlab-api-url": "HTTPS://GITLAB.example.org/api/v4/",
        });
        const result = await controller.getIMSToken("imsuser-good", "ims-good");
        assert.equal(result.token, "victim-token");
    });

    it("refuses the token for another IMS than the one of the IMSUser", async () => {
        const result = await controller.getIMSToken("imsuser-good", "ims-other");
        assert.equal(result.token, null);
        assert.match(result.message, /does not belong/);
    });

    it("refuses the token if the IMS has a foreign API URL (I1)", async () => {
        const result = await controller.getIMSToken("imsuser-evil-api", "ims-evil");
        assert.equal(result.token, null);
        assert.match(result.message, /does not match/);
    });

    it("refuses the token if the IMS has another web URL than the instance", async () => {
        backendImsUsers.get("imsuser-good").ims = ims("ims-good", { "gitlab-url": "https://attacker.example.com" });
        const result = await controller.getIMSToken("imsuser-good", "ims-good");
        assert.equal(result.token, null);
    });

    it("fails closed without throwing if the login data cannot be loaded", async () => {
        imsUserLinks.set("imsuser-good", new Error('Could not decrypt login data field "token"'));
        const result = await controller.getIMSToken("imsuser-good", "ims-good");
        assert.equal(result.token, null);
        assert.equal(result.isImsUserKnown, true);
        assert.match(result.message, /Could not load the login data/);
    });

    it("says that the token cannot be decrypted", async () => {
        const encrypted = new LoginDataCipher(randomBytes(32)).encryptSecrets(allLoginData[0].data);
        allLoginData[0].data = new LoginDataCipher(randomBytes(32)).decryptSecrets(encrypted);
        const result = await controller.getIMSToken("imsuser-good", "ims-good");
        assert.equal(result.token, null);
        assert.equal(result.isImsUserKnown, true);
        assert.match(result.message, /cannot be decrypted/);
        assert.ok(!JSON.stringify(result).includes(encrypted.token));
    });

    it("tells that the token of an OAuth login cannot be decrypted", async () => {
        const strategy = controller["strategyService"].getStrategyByName("gitlab-token");
        strategy.getSyncDataForLoginData = async () => {
            throw new UnreadableTokenError();
        };
        const result = await controller.getIMSToken("imsuser-good", "ims-good");
        assert.equal(result.token, null);
        assert.match(result.message, /cannot be decrypted/);
    });

    it("names a secret that was overwritten by the placeholder, unless there is still a token", async () => {
        const [inst] = instances;
        inst.instanceConfig = { ...inst.instanceConfig, clientSecret: "**********" };
        assert.equal((await controller.getIMSToken("imsuser-good", "ims-good")).token, "victim-token");
        allLoginData[0].data = { gitlab_id: "7" };
        const result = await controller.getIMSToken("imsuser-good", "ims-good");
        assert.equal(result.token, null);
        assert.match(result.message, /administrator has to enter clientSecret again/);
    });

    it("names an incomplete configuration", async () => {
        const strategy = controller["strategyService"].getStrategyByName("gitlab-token");
        strategy.getImsUrlConstraintsForStrategyInstance = () => {
            throw new InstanceConfigError("set baseUrl");
        };
        const result = await controller.getIMSToken("imsuser-good", "ims-good");
        assert.equal(result.token, null);
        assert.equal(result.message, "set baseUrl");
    });

    it("logs a failed login data load once, without an unhandled rejection (L-1)", async () => {
        imsUserLinks.set("imsuser-good", new Error('Could not decrypt login data field "token"'));
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        const warnings: unknown[][] = [];
        (controller as any).logger = { warn: (...args: unknown[]) => warnings.push(args) };
        try {
            const result = await controller.getIMSToken("imsuser-good", "ims-good");
            await new Promise((resolve) => setImmediate(resolve));
            await new Promise((resolve) => setImmediate(resolve));
            assert.equal(result.token, null);
            assert.match(result.message, /Could not load the login data/);
            assert.deepEqual(unhandled, []);
            assert.equal(warnings.length, 1);
            assert.deepEqual(warnings[0], [
                'Could not load the login data of ims user imsuser-good: Could not decrypt login data field "token"',
            ]);
        } finally {
            process.off("unhandledRejection", onUnhandled);
        }
    });

    describe("IMSUser without login data (L-2)", () => {
        beforeEach(() => {
            // e.g. created by the import of api-sync: known to the backend, not linked in the login service
            backendImsUsers.set("imsuser-imported", {
                ims: ims("ims-good", { "gitlab-url": GOOD_HOST }),
                gitlabId: "9",
            });
        });

        it("says that the IMSUser is not linked, not that the id is unknown", async () => {
            const result = await controller.getIMSToken("imsuser-imported", "ims-good");
            assert.equal(result.token, null);
            assert.equal(result.isImsUserKnown, false);
            assert.match(result.message, /^The ims user is not linked to any login data/);
        });

        it("says so as well for a link without login data", async () => {
            imsUserLinks.set("imsuser-good", null);
            const result = await controller.getIMSToken("imsuser-good", "ims-good");
            assert.equal(result.token, null);
            assert.equal(result.isImsUserKnown, false);
            assert.match(result.message, /^The ims user is not linked to any login data/);
        });

        it("reports an IMSUser of another IMS as such", async () => {
            const result = await controller.getIMSToken("imsuser-imported", "ims-other");
            assert.equal(result.token, null);
            assert.equal(result.message, "The ims user does not belong to the given IMS");
        });

        it("keeps the unknown-id answer for ids that are not IMSUsers", async () => {
            const result = await controller.getIMSToken("no-such-id", "ims-good");
            assert.deepEqual(result, { token: null, isImsUserKnown: false, message: "No ims user known for this id" });
        });

        it("does not claim an unknown id if the backend cannot be asked", async () => {
            backendDown = true;
            const result = await controller.getIMSToken("imsuser-imported", "ims-good");
            assert.equal(result.token, null);
            assert.equal(result.isImsUserKnown, false);
            assert.match(result.message, /could not check the id/);
        });
    });

    it("fails closed if the backend cannot load the IMSUser", async () => {
        backendImsUsers.delete("imsuser-good");
        const result = await controller.getIMSToken("imsuser-good", "ims-good");
        assert.equal(result.token, null);
        assert.equal(result.isImsUserKnown, true);
    });

    it("passes the reason of the strategy and strategy specific keys on", async () => {
        const strategy = controller["strategyService"].getStrategyByName("gitlab-token");
        strategy.getSyncDataForLoginData = async () => ({ token: null, type: "PAT", message: "site not authorized" });
        assert.deepEqual(await controller.getIMSToken("imsuser-good", "ims-good"), {
            token: null,
            isImsUserKnown: true,
            message: "site not authorized",
            type: "PAT",
        });
        strategy.getSyncDataForLoginData = async () => ({ token: "t", type: "PAT", email: "bot@example.org" });
        assert.deepEqual(await controller.getIMSToken("imsuser-good", "ims-good"), {
            token: "t",
            isImsUserKnown: true,
            message: null,
            type: "PAT",
            email: "bot@example.org",
        });
    });

    it("does not use the fallback login data for a foreign API URL", async () => {
        // Second (PAT) instance of the same user; the linked login data cannot provide a token
        const second = instance("inst-second", { baseUrl: GOOD_HOST });
        instances.push(second);
        const secondLoginData = loginData("ld-second", second, "user-victim", {
            gitlab_id: "7",
            token: "second-token",
        });
        secondLoginData["_instanceId"] = second.id;
        allLoginData.push(secondLoginData);
        allLoginData[0].state = LoginState.BLOCKED;

        const good = await controller.getIMSToken("imsuser-good", "ims-good");
        assert.equal(good.token, "second-token");

        const evil = await controller.getIMSToken("imsuser-evil-api", "ims-evil");
        assert.equal(evil.token, null);
    });

    it("does not link IMSUsers of an IMS with a foreign API URL", async () => {
        assert.equal(await findingService.findLoginDataForImsUser("imsuser-evil-api"), null);
        assert.equal((await findingService.findLoginDataForImsUser("imsuser-good"))?.id, "ld-victim");
    });

    it("login-side search ignores IMSs with a foreign API URL", async () => {
        const result = await findingService.findImsUserIdsForLoginData(allLoginData[0]);
        assert.deepEqual(result.imsUserIds, ["imsuser-good"]);
        assert.deepEqual(result.imsIdsWithoutImsUsers, []);
    });

    it("finds IMSs with another spelling of the web URL, but no other ones", async () => {
        for (const [url, matches] of [
            [`${GOOD_HOST}/`, true],
            ["HTTPS://GitLab.example.org:443", true],
            [`${GOOD_HOST}/group`, false],
            [`${GOOD_HOST}:8443`, false],
            ["http://gitlab.example.org", false],
            ["https://gitlab.example.org.evil.example", false],
            [null, false],
        ] as const) {
            backendImsUsers.get("imsuser-good").ims = ims("ims-good", { "gitlab-url": url });
            const { imsUserIds } = await findingService.findImsUserIdsForLoginData(allLoginData[0]);
            assert.deepEqual(imsUserIds, matches ? ["imsuser-good"] : [], `login side: ${url}`);
            const { token } = await controller.getIMSToken("imsuser-good", "ims-good");
            assert.equal(token, matches ? "victim-token" : null, `token: ${url}`);
        }
        // the backend only compares exactly: the URL must not narrow its result
        assert.deepEqual(lastImsFilter.templatedFields, []);
    });

    describe("sync-others consent (CAN_SYNC_OTHERS)", () => {
        it("refuses the token if the owner has not allowed syncing others' content on the IMS", async () => {
            syncOthersConsents = new Set(["ims-other|gropius-user-victim"]);
            const result = await controller.getIMSToken("imsuser-good", "ims-good");
            assert.equal(result.token, null);
            assert.equal(result.isImsUserKnown, true);
            assert.match(result.message, /has not allowed syncing others' content on this IMS \(CAN_SYNC_OTHERS\)/);
        });

        it("refuses the token if another user consented, but not the owner", async () => {
            syncOthersConsents = new Set(["ims-good|gropius-someone-else"]);
            const result = await controller.getIMSToken("imsuser-good", "ims-good");
            assert.equal(result.token, null);
        });

        it("fails closed if the backend cannot answer the consent query", async () => {
            syncOthersConsents = null;
            const result = await controller.getIMSToken("imsuser-good", "ims-good");
            assert.equal(result.token, null);
            assert.match(result.message, /Could not verify/);
        });

        it("refuses the token if the login data has no Gropius user", async () => {
            allLoginData[0].user = Promise.resolve({ id: "user-victim", neo4jId: null } as any);
            const result = await controller.getIMSToken("imsuser-good", "ims-good");
            assert.equal(result.token, null);
        });

        it("applies the consent check to the fallback login data, querying once per user", async () => {
            const second = instance("inst-second", { baseUrl: GOOD_HOST });
            instances.push(second);
            const secondLoginData = loginData("ld-second", second, "user-victim", {
                gitlab_id: "7",
                token: "second-token",
            });
            secondLoginData["_instanceId"] = second.id;
            allLoginData.push(secondLoginData);
            // the linked login data has no token, so the fallback is tried
            allLoginData[0].data = { gitlab_id: "7" };

            syncOthersConsents = new Set();
            const refused = await controller.getIMSToken("imsuser-good", "ims-good");
            assert.equal(refused.token, null);
            assert.match(refused.message, /CAN_SYNC_OTHERS/);
            assert.equal(consentQueries, 1);

            syncOthersConsents = new Set(["ims-good|gropius-user-victim"]);
            const allowed = await controller.getIMSToken("imsuser-good", "ims-good");
            assert.equal(allowed.token, "second-token");
        });
    });
});
