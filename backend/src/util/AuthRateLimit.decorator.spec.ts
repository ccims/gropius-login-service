import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { Controller, type INestApplication, Post } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { DEVICE_CODE_GRANT_TYPE, TokenRateLimit } from "./AuthRateLimit.decorator.js";

@Controller()
class TokenEndpoint {
    @Post("token")
    @TokenRateLimit()
    token() {}
}

describe("TokenRateLimit", () => {
    let app: INestApplication;

    beforeEach(async () => {
        const module = await Test.createTestingModule({
            imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }])],
            controllers: [TokenEndpoint],
            providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
        }).compile();
        app = module.createNestApplication({ logger: false });
        await app.listen(0, "127.0.0.1");
    });

    afterEach(() => app.close());

    async function request(count: number, grantType: string): Promise<number[]> {
        const { port } = app.getHttpServer().address() as AddressInfo;
        const statuses: number[] = [];
        for (let index = 0; index < count; index++) {
            const body = new URLSearchParams({ grant_type: grantType });
            statuses.push((await fetch(`http://127.0.0.1:${port}/token`, { method: "POST", body })).status);
        }
        return statuses;
    }

    it("counts polls with a device code on their own", async () => {
        const polls = await request(61, DEVICE_CODE_GRANT_TYPE);
        assert.deepEqual(polls.slice(0, 60), Array(60).fill(201));
        assert.equal(polls[60], 429);
        const others = await request(11, "refresh_token");
        assert.deepEqual(others.slice(0, 10), Array(10).fill(201));
        assert.equal(others[10], 429);
    });
});
