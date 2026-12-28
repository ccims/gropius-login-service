import { Injectable, Logger } from "@nestjs/common";
import type { Request, Response } from "express";
import { OauthTokenResponse } from "../api-oauth/types.js";
import { OAuthHttpException } from "../errors/OAuthHttpException.js";
import { AuthClient } from "../model/postgres/AuthClient.entity.js";
import { DeviceAuthorizationState } from "../model/postgres/DeviceAuthorization.entity.js";
import { ActiveLoginAccessService } from "../model/services/active-login-access.service.js";
import { ActiveLoginService } from "../model/services/active-login.service.js";
import { DeviceAuthorizationService } from "../model/services/device-authorization.service.js";
import { hash } from "../util/utils.js";
import { TokenIssueService } from "./token-issue.service.js";
import { SESSION_ENDED_MESSAGE } from "./x-token-exchange-refresh-token.service.js";

@Injectable()
export class TokenExchangeDeviceCodeService {
    private readonly logger = new Logger(TokenExchangeDeviceCodeService.name);

    constructor(
        private readonly deviceAuthorizationService: DeviceAuthorizationService,
        private readonly activeLoginService: ActiveLoginService,
        private readonly activeLoginAccessService: ActiveLoginAccessService,
        private readonly tokenIssueService: TokenIssueService,
    ) {}

    /**
     * Exchange device code for access token, once the user approved (RFC 8628 section 3.4)
     */
    async use(req: Request, res: Response, client: AuthClient): Promise<OauthTokenResponse> {
        if (!client.allowsDeviceFlow) {
            throw new OAuthHttpException("unauthorized_client", "The client may not use device codes");
        }
        const deviceCode = req.body.device_code;
        if (typeof deviceCode !== "string" || !deviceCode) {
            throw new OAuthHttpException("invalid_request", "Device code missing");
        }

        const deviceCodeHash = hash(deviceCode);
        const entry = await this.deviceAuthorizationService.findOneBy({ deviceCodeHash, clientId: client.id });
        if (!entry) {
            throw new OAuthHttpException("invalid_grant", "The device code is unknown or was used already");
        }
        if (entry.expires <= new Date()) {
            throw new OAuthHttpException("expired_token", "The code has expired");
        }
        if (!(await this.deviceAuthorizationService.poll(entry))) {
            throw new OAuthHttpException("slow_down", "The client asks too often");
        }
        if (entry.state === DeviceAuthorizationState.DENIED) {
            throw new OAuthHttpException("access_denied", "The user rejected the sign-in");
        }
        if (entry.state !== DeviceAuthorizationState.APPROVED) {
            throw new OAuthHttpException("authorization_pending", "The user did not approve the sign-in yet");
        }

        const { activeLogin } = entry;
        if (!activeLogin?.isValid || activeLogin.isExpired) {
            throw new OAuthHttpException("invalid_grant", SESSION_ENDED_MESSAGE);
        }
        await this.activeLoginService.extendExpiration(activeLogin);

        // the database lets only one of several simultaneous requests claim the code, as for authorization codes
        const activeLoginAccess = await this.activeLoginAccessService.claimAuthorizationCode(
            activeLogin,
            deviceCodeHash,
        );
        if (!activeLoginAccess) {
            this.logger.warn(`Device code was used twice for active login ${activeLogin.id}`);
            throw new OAuthHttpException("invalid_grant", "The device code is unknown or was used already");
        }
        await this.deviceAuthorizationService.delete(entry.id);

        return this.tokenIssueService.use(client, activeLogin, activeLoginAccess, entry.scope, entry.decided);
    }
}
