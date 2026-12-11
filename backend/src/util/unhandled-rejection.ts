/**
 * Minimal logger and process interfaces, so that the handler can be tested without touching the real process.
 */
interface ErrorLogger {
    error(message: string, stack?: string): void;
}

interface RejectionSource {
    on(event: "unhandledRejection", listener: (reason: unknown) => void): unknown;
}

/**
 * Logs unhandled promise rejections instead of letting Node terminate the process.
 *
 * TypeORM's lazy relations attach a `.then()` without a rejection handler to the loading promise
 * (`RelationLoader.setPromise`). If loading a lazy relation fails, the caller awaiting it gets the error
 * (and handles it, e.g. as a 500), but the derived promise rejects unhandled, which makes Node exit.
 * Loading a login data whose encrypted values cannot be decrypted (wrong or changed
 * `GROPIUS_LOGIN_DATA_ENCRYPTION_KEY`, damaged value) fails this way, e.g. `await imsUser.loginData`,
 * which the sync token handout used: one such row took the whole login service down on every request.
 * The handout now loads the login data with an explicit query; this listener stays as a safety net.
 *
 * @param logger Where to log the rejections
 * @param source The process (only replaced in tests)
 * @returns The installed listener
 */
export function logUnhandledRejections(
    logger: ErrorLogger,
    source: RejectionSource = process,
): (reason: unknown) => void {
    const listener = (reason: unknown) => {
        const message = reason instanceof Error ? reason.message : String(reason);
        logger.error(
            `Unhandled promise rejection (logged, the service keeps running): ${message}`,
            reason instanceof Error ? reason.stack : undefined,
        );
    };
    source.on("unhandledRejection", listener);
    return listener;
}
