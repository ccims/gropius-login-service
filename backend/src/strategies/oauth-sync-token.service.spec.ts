// The model module goes first: the entities import each other in a circle
import "../model/model.module.js";
import assert from "node:assert/strict";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import { OAuthSyncTokenService } from "./oauth-sync-token.service.js";

describe("OAuthSyncTokenService: token refresh (real HTTP)", () => {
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

    function refresh(tokenUrl: string, clientSecret = "secret") {
        const service = Object.create(OAuthSyncTokenService.prototype) as OAuthSyncTokenService;
        const additionalPermanentErrors = ["unauthorized_client"];
        return service["refresh"]({ tokenUrl, clientId: "client", clientSecret, additionalPermanentErrors }, "refresh");
    }

    it("refreshes at the configured endpoint", async () => {
        const url = await listen((_, res) => res.end(JSON.stringify({ access_token: "new", refresh_token: "next" })));
        const result = await refresh(`${url}/token`);
        assert.equal(result.kind, "ok");
    });

    it("does not use up the login if the secret was overwritten by the placeholder", async () => {
        let requests = 0;
        const url = await listen((_, res) => {
            requests++;
            res.writeHead(400).end(JSON.stringify({ error: "unauthorized_client" }));
        });
        assert.equal((await refresh(`${url}/token`)).kind, "permanent");
        assert.equal((await refresh(`${url}/token`, "**********")).kind, "transient");
        assert.equal(requests, 1);
    });

    for (const status of [302, 307, 308]) {
        it(`does not follow a ${status} redirect with the credentials and keeps the login`, async () => {
            const redirected: string[] = [];
            const target = await listen((req, res) => {
                redirected.push(req.url);
                res.end(JSON.stringify({ access_token: "stolen" }));
            });
            const url = await listen((req, res) => {
                res.writeHead(status, { Location: `${target}${req.url}` });
                res.end();
            });
            assert.equal((await refresh(`${url}/token`)).kind, "transient");
            assert.deepEqual(redirected, []);
        });
    }
});
