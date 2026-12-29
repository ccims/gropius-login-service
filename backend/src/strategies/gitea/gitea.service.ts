import { Injectable } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { StrategiesService } from "../../model/services/strategies.service.js";
import { StrategyInstanceService } from "../../model/services/strategy-instance.service.js";
import { OAuthSyncTokenService } from "../oauth-sync-token.service.js";
import { ForgeOAuthStrategy } from "../forge/forge-oauth-strategy.js";
import { GITEA_DESCRIPTOR } from "../forge/forge-config.js";

/**
 * Strategy "gitea": login, registration and sync tokens via OAuth2 for Gitea and Forgejo.
 *
 * See {@link ForgeOAuthStrategy} and {@link GITEA_DESCRIPTOR}.
 */
@Injectable()
export class GiteaStrategyService extends ForgeOAuthStrategy {
    constructor(
        strategiesService: StrategiesService,
        strategyInstanceService: StrategyInstanceService,
        stateJwtService: JwtService,
        oauthSyncTokenService: OAuthSyncTokenService,
    ) {
        super(GITEA_DESCRIPTOR, strategiesService, strategyInstanceService, stateJwtService, oauthSyncTokenService);
    }
}
