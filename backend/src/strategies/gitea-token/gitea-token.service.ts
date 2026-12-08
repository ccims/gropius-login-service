import { Injectable } from "@nestjs/common";
import { StrategiesService } from "../../model/services/strategies.service.js";
import { StrategyInstanceService } from "../../model/services/strategy-instance.service.js";
import { UserLoginDataService } from "../../model/services/user-login-data.service.js";
import { ForgeTokenStrategy } from "../forge/forge-token-strategy.js";
import { GITEA_DESCRIPTOR } from "../forge/forge-config.js";

/**
 * Strategy "gitea-token": sync using a Gitea/Forgejo personal access token, validated via `GET <api>/user`.
 *
 * See {@link ForgeTokenStrategy} and {@link GITEA_DESCRIPTOR}.
 */
@Injectable()
export class GiteaTokenStrategyService extends ForgeTokenStrategy {
    constructor(
        strategiesService: StrategiesService,
        strategyInstanceService: StrategyInstanceService,
        loginDataService: UserLoginDataService,
    ) {
        super(GITEA_DESCRIPTOR, "gitea-token", strategiesService, strategyInstanceService, loginDataService);
    }
}
