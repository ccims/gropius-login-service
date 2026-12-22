import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "crypto";
import { inspect } from "node:util";
import {
    ENCRYPTED_VALUE_PREFIX,
    getLoginDataCipher,
    getUnreadableSecretFields,
    LoginDataCipher,
    loginDataEncryptionTransformer,
    parseLoginDataEncryptionKey,
} from "./login-data-encryption.js";
import { validationSchema } from "./configuration-validator.js";

const KEY = randomBytes(32);
const OTHER_KEY = randomBytes(32);

describe("LoginDataCipher", () => {
    const cipher = new LoginDataCipher(KEY);

    it("round trips the secret fields and leaves the others in plaintext", () => {
        const data = {
            username: "u",
            gitlab_id: "7",
            token: "personal-access-token",
            accessToken: "oauth-access-token",
            refreshToken: "oauth-refresh-token",
            expiresAt: "2030-01-01T00:00:00Z",
        };
        const stored = cipher.encryptSecrets(data);
        for (const field of ["token", "accessToken", "refreshToken"]) {
            assert.ok(stored[field].startsWith(ENCRYPTED_VALUE_PREFIX), field);
            assert.ok(!stored[field].includes(data[field]));
        }
        assert.equal(stored.username, "u");
        assert.equal(stored.gitlab_id, "7");
        assert.equal(stored.expiresAt, data.expiresAt);
        // the entity value is not modified
        assert.equal(data.token, "personal-access-token");
        assert.deepEqual(cipher.decryptSecrets(stored), data);
    });

    it("uses a fresh IV per value", () => {
        assert.notEqual(cipher.encryptValue("same", "token"), cipher.encryptValue("same", "token"));
    });

    it("reads legacy plaintext values and encrypts them on the next write", () => {
        const legacy = { token: "legacy-pat", jira_id: "j" };
        assert.deepEqual(cipher.decryptSecrets(legacy), legacy);
        const rewritten = cipher.encryptSecrets(cipher.decryptSecrets(legacy));
        assert.ok(rewritten.token.startsWith(ENCRYPTED_VALUE_PREFIX));
        assert.deepEqual(cipher.decryptSecrets(rewritten), legacy);
    });

    it("does not encrypt already encrypted values twice", () => {
        const once = cipher.encryptSecrets({ token: "x" });
        assert.equal(cipher.encryptSecrets(once).token, once.token);
    });

    /** The value is missing in the loaded data */
    function assertUnreadable(reader: LoginDataCipher, stored: object, field: string) {
        const loaded = reader.decryptSecrets(stored);
        assert.equal(field in loaded, false);
        assert.deepEqual(getUnreadableSecretFields(loaded), [field]);
        // neither in the JSON nor in logs
        for (const text of [JSON.stringify(loaded), inspect(loaded, { showHidden: true, depth: 10 })]) {
            assert.ok(!text.includes(ENCRYPTED_VALUE_PREFIX));
        }
        assert.deepEqual(reader.encryptSecrets(loaded), stored, "written back unchanged");
    }

    it("does not return a value with a wrong key", () => {
        const stored = cipher.encryptSecrets({ accessToken: "at", expiresAt: "2030" });
        assertUnreadable(new LoginDataCipher(OTHER_KEY), stored, "accessToken");
        assert.deepEqual(getUnreadableSecretFields(cipher.decryptSecrets(stored)), []);
    });

    it("keeps an unreadable value until a new one is set", () => {
        const stored = cipher.encryptSecrets({ accessToken: "at", refreshToken: "rt" });
        const other = new LoginDataCipher(OTHER_KEY);
        const loaded = other.decryptSecrets(stored);
        for (const empty of [null, undefined, ""]) {
            assert.deepEqual(other.encryptSecrets({ ...loaded, accessToken: empty }), stored);
        }
        const changed = { ...loaded, accessToken: "new" };
        assert.deepEqual(getUnreadableSecretFields(changed), ["refreshToken"]);
        const rewritten = other.encryptSecrets(changed);
        assert.equal(rewritten.refreshToken, stored.refreshToken);
        assert.equal(other.decryptSecrets(rewritten).accessToken, "new");
        assert.equal(cipher.decryptSecrets(rewritten).refreshToken, "rt");
    });

    it("does not return tampered values and values moved to another field", () => {
        const stored = cipher.encryptSecrets({ accessToken: "at", refreshToken: "rt" });
        const raw = Buffer.from(stored.accessToken.slice(ENCRYPTED_VALUE_PREFIX.length), "base64");
        raw[raw.length - 1] ^= 1;
        assertUnreadable(cipher, { accessToken: ENCRYPTED_VALUE_PREFIX + raw.toString("base64") }, "accessToken");
        assertUnreadable(cipher, { refreshToken: stored.accessToken }, "refreshToken");
        assertUnreadable(cipher, { token: ENCRYPTED_VALUE_PREFIX + "AAAA" }, "token");
    });

    it("without a key, writes plaintext and does not return encrypted values", () => {
        const noKey = new LoginDataCipher(null);
        assert.deepEqual(noKey.encryptSecrets({ token: "t" }), { token: "t" });
        assertUnreadable(noKey, cipher.encryptSecrets({ token: "t" }), "token");
    });

    it("passes null, empty values and non-objects through", () => {
        assert.equal(cipher.encryptSecrets(null), null);
        assert.equal(cipher.decryptSecrets(undefined), undefined);
        assert.deepEqual(cipher.encryptSecrets({ token: "", accessToken: null }), { token: "", accessToken: null });
        assert.deepEqual(cipher.encryptSecrets({}), {});
    });
});

describe("loginDataEncryptionTransformer", () => {
    let previous: string | undefined;
    beforeEach(() => {
        previous = process.env.GROPIUS_LOGIN_DATA_ENCRYPTION_KEY;
    });
    afterEach(() => {
        if (previous === undefined) {
            delete process.env.GROPIUS_LOGIN_DATA_ENCRYPTION_KEY;
        } else {
            process.env.GROPIUS_LOGIN_DATA_ENCRYPTION_KEY = previous;
        }
    });

    it("uses the key from the environment", () => {
        process.env.GROPIUS_LOGIN_DATA_ENCRYPTION_KEY = KEY.toString("base64");
        assert.equal(getLoginDataCipher().isEnabled, true);
        const stored = loginDataEncryptionTransformer.to({ refreshToken: "rt" });
        assert.ok(stored.refreshToken.startsWith(ENCRYPTED_VALUE_PREFIX));
        assert.deepEqual(loginDataEncryptionTransformer.from(stored), { refreshToken: "rt" });

        process.env.GROPIUS_LOGIN_DATA_ENCRYPTION_KEY = OTHER_KEY.toString("base64");
        assert.equal(loginDataEncryptionTransformer.from(stored).refreshToken, undefined);

        delete process.env.GROPIUS_LOGIN_DATA_ENCRYPTION_KEY;
        assert.equal(getLoginDataCipher().isEnabled, false);
    });
});

describe("GROPIUS_LOGIN_DATA_ENCRYPTION_KEY validation", () => {
    const validKey = KEY.toString("base64");
    const validate = (env: Record<string, string>) =>
        validationSchema.validate(
            {
                GROPIUS_ACCESS_TOKEN_EXPIRATION_TIME_MS: "600000",
                GROPIUS_DEFAULT_USER_STRATEGY_INSTANCE_NAME: "x",
                GROPIUS_ENDPOINT: "http://localhost:4200",
                GROPIUS_LOGIN_SYNC_API_SECRET: "3f0a9c1e5b7d2468ace013579bdf2468",
                GROPIUS_OAUTH_PUBLIC_KEY: "k",
                GROPIUS_OAUTH_PRIVATE_KEY: "k",
                GROPIUS_LOGIN_SPECIFIC_PUBLIC_KEY: "k",
                GROPIUS_LOGIN_SPECIFIC_PRIVATE_KEY: "k",
                GROPIUS_LOGIN_SESSION_SECRET: "s",
                ...env,
            },
            { allowUnknown: true },
        ).error;

    it("is required in production", () => {
        assert.ok(validate({ NODE_ENV: "production" }));
        assert.ok(validate({}));
        assert.equal(validate({ NODE_ENV: "production", GROPIUS_LOGIN_DATA_ENCRYPTION_KEY: validKey }), undefined);
    });

    it("is optional in development and testing", () => {
        assert.equal(validate({ NODE_ENV: "development" }), undefined);
        assert.equal(validate({ NODE_ENV: "testing", GROPIUS_LOGIN_DATA_ENCRYPTION_KEY: "" }), undefined);
    });

    it("rejects keys that are not base64 of 32 bytes", () => {
        for (const key of ["short", randomBytes(16).toString("base64"), "not base64 !!!", "TODO"]) {
            assert.ok(validate({ NODE_ENV: "development", GROPIUS_LOGIN_DATA_ENCRYPTION_KEY: key }), key);
        }
        assert.throws(() => parseLoginDataEncryptionKey(randomBytes(31).toString("base64")), /32 bytes/);
        assert.equal(parseLoginDataEncryptionKey(validKey).length, 32);
    });
});
