import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
import { Logger } from "@nestjs/common";
import type { ValueTransformer } from "typeorm";

/**
 * Transparent encryption of the secrets in `user_login_data.data` and `active_login.data`
 * (IMS access tokens, refresh tokens and PATs), applied as a TypeORM column transformer.
 *
 * Only the values of the keys in {@link LOGIN_DATA_SECRET_KEYS} are encrypted (top level of the JSON object);
 * all other keys stay plaintext, because the IMSUser matching queries them with `data @> ...`.
 *
 * Format of an encrypted value: `enc:v1:<base64(iv (12 bytes) | auth tag (16 bytes) | ciphertext)>`,
 * AES-256-GCM with the key from `GROPIUS_LOGIN_DATA_ENCRYPTION_KEY` (base64, 32 bytes) and the JSON key name
 * as additional authenticated data (a value cannot be moved to another key).
 *
 * Values without the prefix are legacy plaintext: they are read as they are and encrypted on the next write
 * of the row. Without a key (only allowed in development/testing) values are written in plaintext,
 * and an encrypted value is unreadable.
 *
 * An unreadable value (wrong or missing key, tampered value) is missing in the loaded data, so it cannot be used
 * by accident, and one such row does not make a query for several rows fail. The loaded data remembers the stored
 * value ({@link UnreadableSecrets}) and writes it back unchanged unless a new value is set, so that restoring the
 * old key still works.
 */

/**
 * Keys of the login data / active login data whose values are secrets
 */
export const LOGIN_DATA_SECRET_KEYS: readonly string[] = [
    "token",
    "accessToken",
    "refreshToken",
    "access_token",
    "refresh_token",
    "idToken",
    "id_token",
];

export const ENCRYPTED_VALUE_PREFIX = "enc:v1:";

export const LOGIN_DATA_ENCRYPTION_KEY_ENV = "GROPIUS_LOGIN_DATA_ENCRYPTION_KEY";

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

/**
 * Decodes and checks a base64 encoded 32 byte key.
 *
 * @param base64Key The key as configured
 * @returns The key bytes
 * @throws If the value is not base64 of exactly 32 bytes
 */
export function parseLoginDataEncryptionKey(base64Key: string): Buffer {
    const trimmed = base64Key.trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
        throw new Error(`${LOGIN_DATA_ENCRYPTION_KEY_ENV} must be base64 encoded`);
    }
    const key = Buffer.from(trimmed, "base64");
    if (key.length != 32) {
        throw new Error(`${LOGIN_DATA_ENCRYPTION_KEY_ENV} must be 32 bytes (base64), e.g. \`openssl rand -base64 32\``);
    }
    return key;
}

/**
 * The stored values that could not be decrypted. Kept in a private field, so that they do not get into logs.
 * Has to be a class: TypeORM copies plain objects before it calls the transformer.
 */
class UnreadableSecrets {
    readonly #storedValues: Record<string, string> = {};

    /**
     * Why the (last) value is unreadable. Does not contain the value
     */
    reason: string;

    add(field: string, storedValue: string, reason: string) {
        this.#storedValues[field] = storedValue;
        this.reason = reason;
    }

    get fields(): string[] {
        return Object.keys(this.#storedValues);
    }

    getStoredValue(field: string): string {
        return this.#storedValues[field];
    }

    toJSON(): undefined {
        return undefined;
    }
}

/**
 * There is no usable token, because the stored one cannot be decrypted. Its owner has to link the account again.
 */
export class UnreadableTokenError extends Error {
    constructor() {
        super("The stored token cannot be decrypted");
    }
}

/**
 * Key of the {@link UnreadableSecrets} in loaded data; never stored.
 * Not a symbol, as TypeORM only copies string keys before it calls the transformer.
 */
const UNREADABLE_SECRETS = "$unreadableSecrets";

function getUnreadableSecrets(data: unknown): UnreadableSecrets | undefined {
    const unreadable = data?.[UNREADABLE_SECRETS];
    return unreadable instanceof UnreadableSecrets ? unreadable : undefined;
}

/**
 * Finds the secrets that are stored for a login data or active login, but cannot be decrypted.
 *
 * @param data The `data` of the entity
 * @returns The names of the fields that are unreadable and have not been set to a new value
 */
export function getUnreadableSecretFields(data: object | null | undefined): string[] {
    return getUnreadableSecrets(data)?.fields.filter((field) => !data[field]) ?? [];
}

const logger = new Logger("LoginDataEncryption");
const reportedEntities = new Set<string>();

/**
 * Logs that secrets of an entity are unreadable, once per entity (they are loaded again and again by the sync)
 *
 * @param entityName What the entity is, for the message
 * @param id The id of the entity
 * @param data The `data` of the entity
 */
export function reportUnreadableSecrets(entityName: string, id: string, data: object | null | undefined): void {
    const fields = getUnreadableSecretFields(data);
    const key = `${entityName} ${id}`;
    if (fields.length == 0 || reportedEntities.has(key)) {
        return;
    }
    reportedEntities.add(key);
    logger.warn(
        `${fields.join(", ")} of ${key} cannot be decrypted and will not be used: ` +
            `${getUnreadableSecrets(data).reason}. ` +
            `Restore the old ${LOGIN_DATA_ENCRYPTION_KEY_ENV}, or let the user link the account again.`,
    );
}

export class LoginDataCipher {
    /**
     * @param key The 32 byte AES key, or null if encryption is disabled (development only)
     */
    constructor(private readonly key: Buffer | null) {}

    get isEnabled(): boolean {
        return this.key != null;
    }

    encryptValue(value: string, field: string): string {
        if (!this.key) {
            return value;
        }
        const iv = randomBytes(IV_LENGTH);
        const cipher = createCipheriv(ALGORITHM, this.key, iv, { authTagLength: TAG_LENGTH });
        cipher.setAAD(Buffer.from(field, "utf8"));
        const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
        return ENCRYPTED_VALUE_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
    }

    decryptValue(value: string, field: string): string {
        if (!value.startsWith(ENCRYPTED_VALUE_PREFIX)) {
            // legacy plaintext
            return value;
        }
        if (!this.key) {
            throw new Error(
                `Login data field "${field}" is encrypted, but ${LOGIN_DATA_ENCRYPTION_KEY_ENV} is not configured`,
            );
        }
        const raw = Buffer.from(value.slice(ENCRYPTED_VALUE_PREFIX.length), "base64");
        if (raw.length < IV_LENGTH + TAG_LENGTH) {
            throw new Error(`Login data field "${field}" is not a valid encrypted value`);
        }
        try {
            const decipher = createDecipheriv(ALGORITHM, this.key, raw.subarray(0, IV_LENGTH), {
                authTagLength: TAG_LENGTH,
            });
            decipher.setAAD(Buffer.from(field, "utf8"));
            decipher.setAuthTag(raw.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH));
            return Buffer.concat([decipher.update(raw.subarray(IV_LENGTH + TAG_LENGTH)), decipher.final()]).toString(
                "utf8",
            );
        } catch {
            throw new Error(`Could not decrypt login data field "${field}" (wrong ${LOGIN_DATA_ENCRYPTION_KEY_ENV}?)`);
        }
    }

    /**
     * Unreadable values that have not been replaced are contained as they were stored.
     *
     * @returns A copy of the data with the secret values encrypted (the argument is not modified)
     */
    encryptSecrets<T>(data: T): T {
        const encrypted = this.mapSecrets(data, (value, field) =>
            value.startsWith(ENCRYPTED_VALUE_PREFIX) ? value : this.encryptValue(value, field),
        );
        const unreadable = getUnreadableSecrets(data);
        if (!unreadable) {
            return encrypted;
        }
        const copy = { ...encrypted };
        delete copy[UNREADABLE_SECRETS];
        for (const field of getUnreadableSecretFields(data as object)) {
            copy[field] = unreadable.getStoredValue(field);
        }
        return copy;
    }

    /**
     * Values that cannot be decrypted are missing, see {@link getUnreadableSecretFields}.
     *
     * @returns A copy of the data with the secret values decrypted (the argument is not modified)
     */
    decryptSecrets<T>(data: T): T {
        const unreadable = new UnreadableSecrets();
        const decrypted = this.mapSecrets(data, (value, field) => {
            try {
                return this.decryptValue(value, field);
            } catch (err: any) {
                unreadable.add(field, value, err.message);
                return undefined;
            }
        });
        if (unreadable.fields.length > 0) {
            for (const field of unreadable.fields) {
                delete decrypted[field];
            }
            decrypted[UNREADABLE_SECRETS] = unreadable;
        }
        return decrypted;
    }

    private mapSecrets<T>(data: T, fn: (value: string, field: string) => string): T {
        if (data == null || typeof data !== "object" || Array.isArray(data)) {
            return data;
        }
        let copy: Record<string, unknown> | null = null;
        for (const field of LOGIN_DATA_SECRET_KEYS) {
            const value = data[field];
            if (typeof value === "string" && value.length > 0) {
                copy ??= { ...(data as Record<string, unknown>) };
                copy[field] = fn(value, field);
            }
        }
        return (copy ?? data) as T;
    }
}

let cachedCipher: { env: string | undefined; cipher: LoginDataCipher } | null = null;

/**
 * @returns The cipher for the key currently configured in the environment
 */
export function getLoginDataCipher(): LoginDataCipher {
    const env = process.env[LOGIN_DATA_ENCRYPTION_KEY_ENV] || undefined;
    if (!cachedCipher || cachedCipher.env !== env) {
        cachedCipher = { env, cipher: new LoginDataCipher(env ? parseLoginDataEncryptionKey(env) : null) };
    }
    return cachedCipher.cipher;
}

/**
 * Checks the encryption configuration at startup. The schema in `configuration-validator.ts` already requires
 * the key outside development/testing; this logs a warning if it is missing in development/testing.
 *
 * @param logger The logger for the warning
 */
export function checkLoginDataEncryptionAtStartup(logger: Logger): void {
    if (!getLoginDataCipher().isEnabled) {
        logger.warn(
            `${LOGIN_DATA_ENCRYPTION_KEY_ENV} is not set: IMS tokens are stored in plaintext. ` +
                "This is only allowed in development/testing (NODE_ENV); set it e.g. to `openssl rand -base64 32`.",
        );
    }
}

/**
 * TypeORM transformer for the jsonb `data` columns of `UserLoginData` and `ActiveLogin`
 */
export const loginDataEncryptionTransformer: ValueTransformer = {
    to: (value: unknown) => getLoginDataCipher().encryptSecrets(value),
    from: (value: unknown) => getLoginDataCipher().decryptSecrets(value),
};
