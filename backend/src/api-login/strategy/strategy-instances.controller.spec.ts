// Loads the entities in the order the app does (they import each other; a different order fails)
import "../../model/model.module.js";
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { HttpException } from "@nestjs/common";
import { StrategiesService } from "../../model/services/strategies.service.js";
import { GitlabTokenStrategyService } from "../../strategies/gitlab-token/gitlab-token.service.js";
import { JiraStrategyService } from "../../strategies/jira/jira.service.js";
// eslint-disable-next-line max-len
import { JiraTokenDatacenterStrategyService } from "../../strategies/jira-token-datacenter/jira-token-datacenter.service.js";
import { StrategyInstancesController } from "./strategy-instances.controller.js";

const JIRA = "https://jira.example.org";

describe("StrategyInstancesController: invalid instance configs", () => {
    let saved: any[];
    let saveError: Error | null;
    let controller: StrategyInstancesController;

    beforeEach(() => {
        saved = [];
        saveError = null;
        const instanceService: any = {
            save: async (instance: any) => {
                if (saveError) {
                    throw saveError;
                }
                saved.push(instance);
                return instance;
            },
            findOneBy: async () => ({ id: "existing", type: "jira-token-datacenter", instanceConfig: {} }),
        };
        const strategies = new StrategiesService();
        new GitlabTokenStrategyService(strategies, instanceService, {} as any);
        new JiraTokenDatacenterStrategyService(strategies, instanceService, {} as any);
        new JiraStrategyService(strategies, instanceService, {} as any, {} as any, {} as any);
        controller = new StrategyInstancesController(strategies, instanceService);
    });

    function isBadRequest(message: RegExp) {
        return (err: any) => {
            assert.ok(err instanceof HttpException, String(err));
            assert.equal(err.getStatus(), 400);
            assert.match(err.message, message);
            assert.ok(!err.message.includes("pw-secret"));
            return true;
        };
    }

    it("are refused with the reason on creation and update", async () => {
        const invalid: [string, object, RegExp][] = [
            ["jira-token-datacenter", {}, /jira-url|baseUrl/],
            ["jira-token-datacenter", { baseUrl: "pw-secret" }, /baseUrl is not a valid URL/],
            ["jira-token-datacenter", { baseUrl: "https://user:pw-secret@jira.example.org" }, /credentials/],
            ["gitlab-token", { baseUrl: "ftp://pw-secret" }, /http\(s\) URL/],
            [
                "jira",
                { baseUrl: JIRA, clientId: "id", clientSecret: "pw-secret", tokenUrl: "pw-secret" },
                /tokenUrl is not a valid URL/,
            ],
        ];
        for (const [type, instanceConfig, message] of invalid) {
            await assert.rejects(
                controller.createNewInstance({ type, name: "x", instanceConfig }),
                isBadRequest(message),
            );
        }
        await assert.rejects(
            controller.updateStrategyInstance({ instanceConfig: { baseUrl: "pw-secret" } } as any, "existing"),
            isBadRequest(/baseUrl is not a valid URL/),
        );
        assert.equal(saved.length, 0);
    });

    it("do not hide errors of the database", async () => {
        saveError = new Error("connect ECONNREFUSED 10.0.0.5:5432");
        const input = { type: "jira-token-datacenter", name: "x", instanceConfig: { baseUrl: JIRA } };
        // not a HttpException: answered as 500 without the message
        await assert.rejects(controller.createNewInstance(input), (err: any) => err === saveError);
        saveError = null;
        await controller.createNewInstance(input);
        assert.equal(saved.length, 1);
    });
});
