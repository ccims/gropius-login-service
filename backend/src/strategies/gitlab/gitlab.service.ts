import { Injectable } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { StrategiesService } from "../../model/services/strategies.service.js";
import { StrategyInstanceService } from "../../model/services/strategy-instance.service.js";
import { UserLoginDataService } from "../../model/services/user-login-data.service.js";
import { OAuthSyncTokenService } from "../oauth-sync-token.service.js";
import { ForgeOAuthStrategy } from "../forge/forge-oauth-strategy.js";
import { GITLAB_DESCRIPTOR } from "../forge/forge-config.js";

/**
 * Strategy "gitlab": login, registration and sync tokens via OAuth2 for gitlab.com and self-managed GitLab.
 *
 * See {@link ForgeOAuthStrategy} and {@link GITLAB_DESCRIPTOR}.
 */
@Injectable()
export class GitlabStrategyService extends ForgeOAuthStrategy {
    constructor(
        strategiesService: StrategiesService,
        strategyInstanceService: StrategyInstanceService,
        loginDataService: UserLoginDataService,
        stateJwtService: JwtService,
        oauthSyncTokenService: OAuthSyncTokenService,
    ) {
        super(
            GITLAB_DESCRIPTOR,
            strategiesService,
            strategyInstanceService,
            loginDataService,
            stateJwtService,
            oauthSyncTokenService,
        );
    }
}
