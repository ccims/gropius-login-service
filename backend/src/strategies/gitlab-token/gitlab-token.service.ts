import { Injectable } from "@nestjs/common";
import { StrategiesService } from "../../model/services/strategies.service.js";
import { StrategyInstanceService } from "../../model/services/strategy-instance.service.js";
import { UserLoginDataService } from "../../model/services/user-login-data.service.js";
import { ForgeTokenStrategy } from "../forge/forge-token-strategy.js";
import { GITLAB_DESCRIPTOR } from "../forge/forge-config.js";

/**
 * Strategy "gitlab-token": sync using a GitLab personal (or project/group) access token, validated via `GET <api>/user`.
 *
 * See {@link ForgeTokenStrategy} and {@link GITLAB_DESCRIPTOR}.
 */
@Injectable()
export class GitlabTokenStrategyService extends ForgeTokenStrategy {
    constructor(
        strategiesService: StrategiesService,
        strategyInstanceService: StrategyInstanceService,
        loginDataService: UserLoginDataService,
    ) {
        super(GITLAB_DESCRIPTOR, "gitlab-token", strategiesService, strategyInstanceService, loginDataService);
    }
}
