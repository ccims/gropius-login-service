/**
 * Validates an optional list of OAuth scopes in an instance config.
 *
 * @param instanceConfig The instance config
 * @param key The key of the scope list
 * @returns The list of scopes, or null if not configured (use the strategy defaults)
 * @throws Error if the value is neither null nor a list of non-empty strings
 */
export function checkScopes(instanceConfig: object, key: string): string[] | null {
    const value = instanceConfig[key];
    if (value === undefined || value === null) {
        return null;
    }
    if (!Array.isArray(value) || value.some((scope) => typeof scope !== "string" || scope.trim().length == 0)) {
        throw new Error(`${key} must be null or a list of non-empty scope strings`);
    }
    return value.map((scope: string) => scope.trim());
}
