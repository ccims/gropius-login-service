import { Injectable } from "@nestjs/common";
import { TokenScope, TokenService } from "./token.service.js";
import { SESSION_ENDED_MESSAGE } from "./x-token-exchange-refresh-token.service.js";
import { OauthTokenResponse } from "../api-oauth/types.js";
import { OAuthHttpException } from "../errors/OAuthHttpException.js";
import { ActiveLogin } from "../model/postgres/ActiveLogin.entity.js";
import { ActiveLoginAccess } from "../model/postgres/ActiveLoginAccess.entity.js";
import { AuthClient } from "../model/postgres/AuthClient.entity.js";
import { LoginState } from "../model/postgres/UserLoginData.entity.js";
import { ms2s } from "../util/utils.js";

@Injectable()
export class TokenIssueService {
    constructor(private readonly tokenService: TokenService) {}

    /**
     * Issues the first tokens for a grant (authorization or device code) that was claimed
     *
     * @param activeLoginAccess what claiming the grant created
     * @param grantedAt when the user logged in or agreed, to notice a logout everywhere since then
     */
    async use(
        client: AuthClient,
        activeLogin: ActiveLogin,
        activeLoginAccess: ActiveLoginAccess,
        scope: TokenScope[],
        grantedAt: Date,
    ): Promise<OauthTokenResponse> {
        /**
         * Scope
         */
        for (const requestedScope of scope) {
            if (!client.validScopes.includes(requestedScope)) {
                throw new OAuthHttpException("invalid_scope", "Requested scope not valid for client");
            }
        }

        /**
         * Login Data
         */
        const loginData = await activeLogin.loginInstanceFor;
        if (!loginData) {
            throw new OAuthHttpException("invalid_grant", "No login found for given grant (refresh token/code)");
        }

        if (loginData.state !== LoginState.VALID) {
            throw new OAuthHttpException("invalid_grant", "Login data state is not valid");
        }

        const user = await loginData.user;
        if (!user) {
            throw new OAuthHttpException("invalid_state", "No user for valid login");
        }

        // Checked after creating the access: a simultaneous logout everywhere either deletes it or is seen here
        if (user.revokeTokensBefore > grantedAt) {
            throw new OAuthHttpException("invalid_grant", SESSION_ENDED_MESSAGE);
        }

        /**
         * Response
         */
        const tokenExpiresInMs: number = parseInt(process.env.GROPIUS_ACCESS_TOKEN_EXPIRATION_TIME_MS, 10);
        const accessToken = await this.tokenService.signAccessToken(user, scope, tokenExpiresInMs);

        const refreshToken = await this.tokenService.signRefreshToken(
            activeLoginAccess.id,
            client.id,
            activeLoginAccess.refreshTokenCounter,
            scope,
        );

        return {
            access_token: accessToken,
            token_type: "bearer",
            expires_in: ms2s(tokenExpiresInMs),
            refresh_token: refreshToken,
            scope: scope.join(" "),
        };
    }
}
