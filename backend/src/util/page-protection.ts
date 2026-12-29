import type { NextFunction, Request, Response } from "express";

/**
 * Headers for everything the login service answers, above all its pages: credentials and confirmations are entered there.
 *
 * No other page may embed them, as it could make the user click without seeing on what. Addresses can contain
 * authorization codes, so other servers do not get them as referrer.
 */
export function pageProtection(_req: Request, res: Response, next: NextFunction) {
    res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "same-origin");
    next();
}
