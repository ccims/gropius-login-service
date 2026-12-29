import { isDeepStrictEqual } from "node:util";

/**
 * Shown instead of a secret in a censored instance config. The admin page sends it back if the secret is not changed
 */
export const SECRET_PLACEHOLDER = "**********";

function isObject(value: unknown): value is object {
    return typeof value === "object" && value !== null;
}

/**
 * @param config An instance config
 * @returns The paths of all values that are the placeholder, e.g. `clientSecret` or `oauth.secret`
 */
export function findSecretPlaceholders(config: unknown): string[] {
    if (!isObject(config)) {
        return [];
    }
    return Object.entries(config).flatMap(([key, value]) =>
        value === SECRET_PLACEHOLDER ? [key] : findSecretPlaceholders(value).map((path) => `${key}.${path}`),
    );
}

/**
 * Puts the stored secrets into an edited instance config, where it has the placeholder or no value instead.
 * What is a secret is known from the censored config.
 *
 * Placeholders without a stored secret are kept, so that they can be refused ({@link findSecretPlaceholders}).
 * This includes lists with secrets that were changed, as it is not known which secret belongs to which entry.
 *
 * @param config The edited config. Modified in place
 * @param stored The stored config
 * @param censored The censored stored config
 * @returns The paths of the stored secrets that are used
 */
export function restoreSecrets(config: object, stored: object | undefined, censored: object): string[] {
    const restored: string[] = [];
    for (const [key, shown] of Object.entries(censored)) {
        const given = config[key];
        const storedValue = stored?.[key];
        if (shown === SECRET_PLACEHOLDER) {
            if (given !== undefined && given !== null && given !== "" && given !== SECRET_PLACEHOLDER) {
                continue;
            }
            if (storedValue) {
                config[key] = storedValue;
                restored.push(key);
            } else {
                // there was none, although the censored config shows one
                delete config[key];
            }
        } else if (findSecretPlaceholders(shown).length == 0) {
            continue;
        } else if (Array.isArray(shown)) {
            // compared as sent to the client, i.e. without undefined values
            if (isDeepStrictEqual(given, JSON.parse(JSON.stringify(shown)))) {
                config[key] = structuredClone(storedValue);
                restored.push(key);
            }
        } else {
            const target = given ?? {};
            if (isObject(target)) {
                config[key] = target;
                restored.push(...restoreSecrets(target, storedValue, shown).map((path) => `${key}.${path}`));
            }
        }
    }
    return restored;
}

/**
 * @param value An instance config, or a value in it
 * @returns All absolute http(s) URLs in it
 */
export function findUrls(value: unknown): string[] {
    if (isObject(value)) {
        return Object.values(value).flatMap(findUrls);
    }
    return typeof value === "string" && /^\s*https?:/i.test(value) ? [value] : [];
}
