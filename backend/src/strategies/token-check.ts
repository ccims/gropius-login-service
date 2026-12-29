import { HttpException, HttpStatus } from "@nestjs/common";

/**
 * It is unknown whether a token is valid, because the IMS could not be asked (as opposed to rejecting the token).
 * The message is shown to the user and contains no details; log the cause where it occurs.
 */
export class TokenCheckError extends HttpException {
    /**
     * @param productName The name of the product that was asked, e.g. "GitLab"
     */
    constructor(productName: string) {
        super(
            `The token could not be checked, because ${productName} cannot be reached or gave an unexpected answer. ` +
                "Try again later, or ask an administrator to check the configuration.",
            HttpStatus.BAD_GATEWAY,
        );
    }
}

/**
 * A strategy instance cannot be used until an administrator completes its configuration.
 * The message is shown to users and is the reason the sync gets.
 */
export class InstanceConfigError extends HttpException {
    constructor(message: string) {
        super(message, HttpStatus.INTERNAL_SERVER_ERROR);
    }
}

/**
 * Checks and trims a token submitted by the user.
 *
 * @returns The token, or null if it cannot be one (also keeps values that `fetch` rejects, and quotes in its
 *     error message, out of request headers)
 */
export function cleanToken(token: unknown): string | null {
    const trimmed = typeof token === "string" ? token.trim() : "";
    return /^[\x21-\x7e]+$/.test(trimmed) ? trimmed : null;
}

/**
 * Reads the answer to a request for the user a token belongs to.
 *
 * @param response The answer of the IMS
 * @returns The JSON of the user, or null if the IMS does not accept the token (401, 403)
 * @throws If the answer says nothing about the token (any other status, no JSON)
 */
export async function readTokenOwner(response: Response): Promise<any> {
    if (response.status == HttpStatus.UNAUTHORIZED || response.status == HttpStatus.FORBIDDEN) {
        return null;
    }
    if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
    }
    return response.json();
}
