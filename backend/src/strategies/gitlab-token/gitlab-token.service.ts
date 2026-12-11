import { Injectable } from "@nestjs/common";
import { StrategiesService } from "../../model/services/strategies.service.js";
import { StrategyInstanceService } from "../../model/services/strategy-instance.service.js";
import { UserLoginDataService } from "../../model/services/user-login-data.service.js";
import { ForgeTokenStrategy } from "../forge/forge-token-strategy.js";
import { GITLAB_DESCRIPTOR } from "../forge/forge-config.js";

/**
 * Strategy "gitlab-token": sync using a GitLab personal (or project/group) access token.
 *
 * The token is validated with `GET <api>/user` (default `<gitlab-url>/api/v4/user`, `PRIVATE-TOKEN` header,
 * redirects rejected); the login data is identified by the GitLab instance (strategy instance, e.g.
 * `{"imsTemplatedFieldsFilter": {"gitlab-url": "https://gitlab.example.org"}}`) and the numeric user id only, so a
 * username change does not split an account. See {@link ForgeTokenStrategy} and {@link GITLAB_DESCRIPTOR}.
 *
 * Login data data: `{gitlab_id: "<id>", username, displayName, email, token}`; `token` is encrypted by the login data
 * encryption. IMSUsers are matched by `gitlab_id`.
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
