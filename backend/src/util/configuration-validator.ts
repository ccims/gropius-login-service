import Joi from "joi";
import { parseLoginDataEncryptionKey } from "./login-data-encryption.js";

/**
 * NODE_ENV values in which the service runs in development mode (`.env.dev`, see `app.module.ts`);
 * every other value is production
 */
export const DEVELOPMENT_NODE_ENVS = ["development", "testing"];

export const validationSchema = Joi.object({
    GROPIUS_INTERNAL_BACKEND_ENDPOINT: Joi.string().uri().default("http://localhost:8081/graphql"),
    GROPIUS_INTERNAL_BACKEND_TOKEN: Joi.string(),

    GROPIUS_LOGIN_DATABASE_DRIVER: Joi.string().default("postgres"),
    GROPIUS_LOGIN_DATABASE_HOST: Joi.string().default("localhost"),
    GROPIUS_LOGIN_DATABASE_PORT: Joi.number().integer().min(0).max(65535).default(5432),
    GROPIUS_LOGIN_DATABASE_USER: Joi.string().default("postgres"),
    GROPIUS_LOGIN_DATABASE_PASSWORD: Joi.string().default("postgres"),
    GROPIUS_LOGIN_DATABASE_DATABASE: Joi.string().default("gropius"),

    GROPIUS_FLOW_EXPIRATION_TIME_MS: Joi.number().min(0).default(600000),
    GROPIUS_JWT_ISSUER: Joi.string().default("gropius-login"),
    GROPIUS_ACCESS_TOKEN_EXPIRATION_TIME_MS: Joi.number()
        .min(0)
        .max(10 * 60 * 1000)
        .required(),
    GROPIUS_ACTIVE_LOGIN_EXPIRATION_TIME_MS: Joi.number()
        .min(0)
        .default(30 * 24 * 60 * 60 * 1000),
    GROPIUS_ACTIVE_LOGIN_MAX_EXPIRATION_TIME_MS: Joi.number()
        .min(0)
        .default(12 * 30 * 24 * 60 * 60 * 1000),
    GROPIUS_PERFORM_IMS_USER_SEARCH_ON: Joi.string()
        .pattern(/^((LOGIN|REG|REG_SYNC),)*(LOGIN|REG|REG_SYNC)?$/)
        .default("LOGIN,REG,REG_SYNC"),
    GROPIUS_CLIENT_SECRET_LENGTH: Joi.number().min(15).default(48),
    GROPIUS_LOGIN_LISTEN_PORT: Joi.number().default(3000),
    GROPIUS_LOGIN_ENABLE_OPENAPI: Joi.bool().default(true),

    GROPIUS_PASSPORT_STATE_JWT_ISSUER: Joi.string().default("gropius-login-state"),

    GROPIUS_PASSKEY_RP_ID: Joi.string().optional(),
    GROPIUS_PASSKEY_RP_NAME: Joi.string().default("Gropius"),
    GROPIUS_PASSKEY_ORIGIN: Joi.string().optional(),
    GROPIUS_PASSKEY_USER_VERIFICATION: Joi.string().valid("required", "preferred", "discouraged").default("required"),
    GROPIUS_PASSKEY_TIMEOUT_MS: Joi.number()
        .min(0)
        .default(2 * 60 * 1000),

    GROPIUS_BCRYPT_HASH_ROUNDS: Joi.number().min(8).default(10),
    GROPIUS_AUTHORIZATION_CODE_EXPIRATION_TIME_MS: Joi.number()
        .min(0)
        .default(10 * 60 * 1000),
    GROPIUS_REFRESH_TOKEN_EXPIRATION_TIME_MS: Joi.number()
        .min(0)
        .default(2 * 60 * 60 * 1000),

    GROPIUS_DEFAULT_ENTITIES_ENABLED: Joi.bool().default(true),

    GROPIUS_DEFAULT_STRATEGY_INSTANCE_TYPE: Joi.string().optional(),
    GROPIUS_DEFAULT_STRATEGY_INSTANCE_CONFIG: Joi.string().optional(),
    GROPIUS_DEFAULT_STRATEGY_INSTANCE_NAME: Joi.string().optional(),
    GROPIUS_DEFAULT_USER_USERNAME: Joi.string().optional(),
    GROPIUS_DEFAULT_USER_DISPLAYNAME: Joi.string().optional(),
    GROPIUS_DEFAULT_USER_PASSWORD: Joi.string().optional(),
    GROPIUS_DEFAULT_USER_STRATEGY_INSTANCE_NAME: Joi.string(),

    GROPIUS_DEFAULT_CHECK_DATABASE_CONSISTENT: Joi.string().allow("none", "check", "fix").default("none"),

    GROPIUS_ENDPOINT: Joi.string().uri().required(),

    GROPIUS_LOGIN_SYNC_API_SECRET: Joi.string()
        .min(16)
        .required()
        // Placeholders of the example configs (e.g. `TODO_loginSecret`) are publicly known
        .pattern(/^TODO/i, { invert: true, name: "placeholder (starting with TODO)" }),
    // Key for the encryption of IMS tokens in the login data (see login-data-encryption.ts);
    // required in production, optional (tokens stored in plaintext, startup warning) in development/testing
    GROPIUS_LOGIN_DATA_ENCRYPTION_KEY: Joi.string()
        .custom((value: string) => {
            parseLoginDataEncryptionKey(value);
            return value.trim();
        }, "base64 encoded 32 byte key")
        .when("NODE_ENV", {
            is: Joi.valid(...DEVELOPMENT_NODE_ENVS).required(),
            then: Joi.optional().allow(""),
            otherwise: Joi.required(),
        }),
    // Read-only key for GitLab tokens stored by the former iPraktikum gitlab-token strategy (`encryptedToken`);
    // only needed while such login data exists, they are re-encrypted with GROPIUS_LOGIN_DATA_ENCRYPTION_KEY on use
    GROPIUS_GITLAB_TOKEN_ENCRYPTION_KEY: Joi.string()
        .custom((value: string) => {
            if (Buffer.from(value.trim(), "base64").length !== 32) {
                throw new Error("must be a base64 encoded 32 byte key");
            }
            return value.trim();
        }, "base64 encoded 32 byte key")
        .optional()
        .allow(""),
    GROPIUS_IMS_TOKEN_REFRESH_SKEW_MS: Joi.number()
        .min(0)
        .default(5 * 60 * 1000),
    GROPIUS_OAUTH_PUBLIC_KEY: Joi.string().required(),
    GROPIUS_OAUTH_PRIVATE_KEY: Joi.string().required(),
    GROPIUS_LOGIN_SPECIFIC_PUBLIC_KEY: Joi.string().required(),
    GROPIUS_LOGIN_SPECIFIC_PRIVATE_KEY: Joi.string().required(),

    GROPIUS_RATE_LIMIT_TTL_MS: Joi.number()
        .min(0)
        .default(60 * 1000),
    GROPIUS_RATE_LIMIT_REQUESTS: Joi.number().min(1).default(120),

    GROPIUS_LOGIN_TRUST_PROXY: Joi.alternatives()
        .try(Joi.boolean().truthy("true").falsy("false"), Joi.number().integer().min(0), Joi.string())
        .default(false),
    GROPIUS_LOGIN_SESSION_SECRET: Joi.string().required(),
    GROPIUS_LOGIN_COOKIE_SECURE: Joi.boolean().truthy("true").falsy("false").default(true),
});
