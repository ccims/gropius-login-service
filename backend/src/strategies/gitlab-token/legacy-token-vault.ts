import { createDecipheriv } from "node:crypto";

/**
 * Read-only support for GitLab tokens stored by the former iPraktikum `gitlab-token` strategy (upstream, 2026-10):
 * `UserLoginData.data.encryptedToken` = `v1:<iv b64>:<GCM tag b64>:<ciphertext b64>`, AES-256-GCM with the key from
 * `GROPIUS_GITLAB_TOKEN_ENCRYPTION_KEY` (base64, 32 bytes), no additional authenticated data.
 *
 * New tokens are never written in this format: they are stored as `token` and encrypted by the login data
 * encryption (`GROPIUS_LOGIN_DATA_ENCRYPTION_KEY`, `enc:v1:`, see `util/login-data-encryption.ts`).
 * A legacy value is re-encrypted with that scheme when the login data is written again.
 */

export const LEGACY_GITLAB_TOKEN_KEY_ENV = "GROPIUS_GITLAB_TOKEN_ENCRYPTION_KEY";

/**
 * @returns Whether a legacy key is configured
 */
export function hasLegacyGitlabTokenKey(): boolean {
    return !!process.env[LEGACY_GITLAB_TOKEN_KEY_ENV]?.trim();
}

function legacyKey(): Buffer {
    const value = Buffer.from(process.env[LEGACY_GITLAB_TOKEN_KEY_ENV]?.trim() ?? "", "base64");
    if (value.length !== 32) {
        throw new Error(
            `${LEGACY_GITLAB_TOKEN_KEY_ENV} must contain the base64-encoded 32-byte key the legacy GitLab token was ` +
                "stored with",
        );
    }
    return value;
}

/**
 * Decrypts a legacy `encryptedToken` value.
 *
 * @param value The stored value
 * @returns The token
 * @throws If the key is missing/wrong or the value is malformed or tampered with
 */
export function openLegacyGitlabToken(value: string): string {
    const [version, iv, tag, ciphertext, extra] = value.split(":");
    if (version !== "v1" || !iv || !tag || !ciphertext || extra !== undefined) {
        throw new Error("Invalid encrypted GitLab credential");
    }
    const decipher = createDecipheriv("aes-256-gcm", legacyKey(), Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
}
