import { applyDecorators, type ExecutionContext } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";

/**
 * Requests per window allowed on endpoints that accept credentials or grants.
 *
 * These are literals rather than configuration because decorators are evaluated when the
 * class is defined, which happens before `ConfigModule` has loaded the env files.
 */
const AUTH_RATE_LIMIT_REQUESTS = 10;

/**
 * Length of the rate limit window in milliseconds.
 */
const AUTH_RATE_LIMIT_TTL_MS = 60 * 1000;

/**
 * Tighter rate limit for endpoints that accept credentials, authorization codes or refresh
 * tokens, where an attacker would otherwise be free to guess at full speed.
 *
 * Applied on top of the baseline limit configured in `AppModule`.
 */
export function AuthRateLimit() {
    return applyDecorators(Throttle({ default: { limit: AUTH_RATE_LIMIT_REQUESTS, ttl: AUTH_RATE_LIMIT_TTL_MS } }));
}

export const DEVICE_CODE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

/**
 * Polls with a device code per window. Enough for several sign-ins at once behind one address, as each polls every
 * 5 seconds. Guessing a device code is hopeless at any speed.
 */
const DEVICE_POLL_LIMIT_REQUESTS = 60;

function isDevicePoll(context: ExecutionContext): boolean {
    return context.switchToHttp().getRequest().body?.grant_type === DEVICE_CODE_GRANT_TYPE;
}

/**
 * {@link AuthRateLimit} for the token endpoint. Polling with a device code is counted on its own, so that it neither
 * hits the tight limit nor uses it up for other clients.
 */
export function TokenRateLimit() {
    return applyDecorators(
        Throttle({
            default: {
                limit: (context) => (isDevicePoll(context) ? DEVICE_POLL_LIMIT_REQUESTS : AUTH_RATE_LIMIT_REQUESTS),
                ttl: AUTH_RATE_LIMIT_TTL_MS,
                generateKey: (context, tracker, name) =>
                    `token-${isDevicePoll(context) ? "device" : "other"}-${name}-${tracker}`,
            },
        }),
    );
}
