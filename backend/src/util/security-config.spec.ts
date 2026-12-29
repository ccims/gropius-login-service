import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validationSchema } from "./configuration-validator.js";
import { redactSecrets } from "../strategies/perform-auth-function.service.js";

describe("GROPIUS_LOGIN_SYNC_API_SECRET validation", () => {
    const schema = validationSchema.extract("GROPIUS_LOGIN_SYNC_API_SECRET");

    it("rejects placeholders starting with TODO", () => {
        assert.ok(schema.validate("TODO_loginSecret").error);
        assert.ok(schema.validate("todo-0123456789abcdef").error);
    });

    it("rejects short secrets and accepts long random ones", () => {
        assert.ok(schema.validate("short").error);
        assert.equal(schema.validate("3f0a9c1e5b7d2468ace013579bdf2468").error, undefined);
    });
});

describe("redactSecrets", () => {
    it("redacts token fields and keeps the rest", () => {
        const data = { username: "u", token: "pat", accessToken: "a", refreshToken: "r", gitlab_id: "1" };
        assert.deepEqual(redactSecrets(data), {
            username: "u",
            token: "[REDACTED]",
            accessToken: "[REDACTED]",
            refreshToken: "[REDACTED]",
            gitlab_id: "1",
        });
        assert.equal(data.token, "pat");
    });

    it("passes non-objects through", () => {
        assert.equal(redactSecrets(null), null);
        assert.equal(redactSecrets("x"), "x");
    });
});
