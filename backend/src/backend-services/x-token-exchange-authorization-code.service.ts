import { Injectable, Logger } from "@nestjs/common";
import type { Request, Response } from "express";
import { type AuthorizationCodeResult, TokenService } from "./token.service.js";
import { AuthClient } from "../model/postgres/AuthClient.entity.js";
import { ActiveLoginService } from "../model/services/active-login.service.js";
import { OAuthHttpException } from "../errors/OAuthHttpException.js";
import { SESSION_ENDED_MESSAGE } from "./x-token-exchange-refresh-token.service.js";
import { TokenIssueService } from "./token-issue.service.js";
import { EncryptionService } from "./encryption.service.js";
import { OauthTokenResponse } from "../api-oauth/types.js";
import { compareTimeSafe, hash } from "../util/utils.js";
import { ActiveLoginAccessService } from "../model/services/active-login-access.service.js";

@Injectable()
export class TokenExchangeAuthorizationCodeService {
    private readonly logger = new Logger(TokenExchangeAuthorizationCodeService.name);
    constructor(
        private readonly activeLoginService: ActiveLoginService,
        private readonly tokenService: TokenService,
        private readonly encryptionService: EncryptionService,
        private readonly activeLoginAccessService: ActiveLoginAccessService,
        private readonly tokenIssueService: TokenIssueService,
    ) {}

    /**
     * Exchange authorization code for access token
     */
    async use(req: Request, res: Response, client: AuthClient): Promise<OauthTokenResponse> {
        /**
         * Authorization Code
         */
        const token = req.body.code;
        let data: AuthorizationCodeResult;
        try {
            data = await this.tokenService.verifyAuthorizationCode(token, client.id);
        } catch (err: any) {
            this.logger.warn(err);
            throw new OAuthHttpException("invalid_grant", "Given code was invalid or expired");
        }

        /**
         * Active Login
         */
        const activeLogin = await this.activeLoginService.findOneBy({ id: data.activeLoginId });
        if (!activeLogin?.isValid || activeLogin.isExpired) {
            // e.g. the account was removed since the code was issued
            throw new OAuthHttpException("invalid_grant", SESSION_ENDED_MESSAGE);
        }
        await this.activeLoginService.extendExpiration(activeLogin);

        /**
         * Redirect URI
         *
         * The code carries the redirect uri of the authorize request it came from (RFC 6749
         * section 4.1.3). Codes issued before this was introduced carry none, and the two
         * bundled frontends do not send one yet, so it is only enforced when both sides
         * supply it. Once every client sends `redirect_uri`, make a missing one a hard error.
         */
        const presentedRedirectUri = req.body.redirect_uri;
        if (presentedRedirectUri !== undefined && data.redirectUri !== undefined) {
            if (typeof presentedRedirectUri !== "string" || presentedRedirectUri !== data.redirectUri) {
                this.logger.warn("Redirect uri does not match the one of the authorize request");
                throw new OAuthHttpException("invalid_grant", "Redirect uri does not match");
            }
        } else if (data.redirectUri !== undefined) {
            this.logger.warn(
                `Client ${client.id} redeemed an authorization code without a redirect_uri; ` +
                    "this will become an error in a future release",
            );
        }

        /**
         * Claim the authorization code
         *
         * Inserting the fingerprint under a unique constraint is what makes this single use:
         * checking first and inserting later lets two concurrent requests both pass. A code
         * presented twice means it may have leaked, so every token already issued for this
         * login is revoked (RFC 6819 section 5.2.1.1).
         */
        const activeLoginAccess = await this.activeLoginAccessService.claimAuthorizationCode(activeLogin, hash(token));
        if (!activeLoginAccess) {
            this.logger.warn(`Authorization code replayed for active login ${activeLogin.id}; revoking its tokens`);
            await this.activeLoginAccessService.invalidateByActiveLoginId(activeLogin.id);
            activeLogin.isValid = false;
            await this.activeLoginService.save(activeLogin);
            throw new OAuthHttpException("invalid_grant", "Given code was invalid or expired");
        }

        /**
         * Code Challenge
         */
        const codeVerifier = req.body.code_verifier;
        if (!codeVerifier) {
            this.logger.warn("Code verifier missing");
            throw new OAuthHttpException("invalid_request", "Code verifier missing");
        }

        if (typeof codeVerifier !== "string") {
            this.logger.warn("Code verifier is not a string");
            throw new OAuthHttpException("invalid_request", "Code verifier has invalid format");
        }

        const decryptedCodeChallenge = this.encryptionService.decrypt(data.codeChallenge);
        const codeChallenge = this.tokenService.calculateCodeChallenge(codeVerifier);
        if (!compareTimeSafe(decryptedCodeChallenge, codeChallenge)) {
            this.logger.warn("Code verifier does not match code challenge");
            throw new OAuthHttpException("invalid_request", "Code verifier does not match code challenge");
        }

        return this.tokenIssueService.use(client, activeLogin, activeLoginAccess, data.scope, data.issuedAt);
    }
}
