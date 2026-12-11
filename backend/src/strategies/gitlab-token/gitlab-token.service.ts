import { Injectable, Logger } from "@nestjs/common";
import { StrategiesService } from "../../model/services/strategies.service.js";
import { StrategyInstanceService } from "../../model/services/strategy-instance.service.js";
import { UserLoginDataService } from "../../model/services/user-login-data.service.js";
import { UserLoginData } from "../../model/postgres/UserLoginData.entity.js";
import { getLoginDataCipher } from "../../util/login-data-encryption.js";
import { ForgeTokenStrategy } from "../forge/forge-token-strategy.js";
import { type ForgeUser, GITLAB_DESCRIPTOR, toForgeId } from "../forge/forge-config.js";
import { openLegacyGitlabToken } from "./legacy-token-vault.js";

/**
 * IMSUser templated field of the iPraktikum GitLab sync (`sync-ipraktikum`, IMS template "iPraktikum-Issue-Sync"):
 * the numeric GitLab user id as JSON number
 */
export const IPRAKTIKUM_GITLAB_USER_ID_FIELD = "gitlab-user-id";

/**
 * Strategy "gitlab-token": sync using a GitLab personal (or project/group) access token.
 *
 * The token is validated with `GET <api>/user` (default `<gitlab-url>/api/v4/user`, `PRIVATE-TOKEN` header,
 * redirects rejected); the login data is identified by the GitLab instance (strategy instance, e.g.
 * `{"imsTemplatedFieldsFilter": {"gitlab-url": "https://gitlab.example.org"}}`) and the numeric user id only, so a
 * username change does not split an account. See {@link ForgeTokenStrategy} and {@link GITLAB_DESCRIPTOR}.
 *
 * Login data data: `{gitlab_id: "<id>", gitlabUserId: <id>, username, displayName, email, token}`; `token` is
 * encrypted by the login data encryption. IMSUsers are matched by `gitlab_id` (string, GitLab template of the sync
 * engines) or `gitlab-user-id` (number, iPraktikum template), depending on the IMSUser template of the IMS.
 *
 * Legacy login data of the former iPraktikum strategy (`{gitlabUserId, username, encryptedToken}`) stays usable:
 * `encryptedToken` is read with `GROPIUS_GITLAB_TOKEN_ENCRYPTION_KEY` and re-encrypted as `token` on first use.
 */
@Injectable()
export class GitlabTokenStrategyService extends ForgeTokenStrategy {
    private readonly logger = new Logger(GitlabTokenStrategyService.name);

    constructor(
        strategiesService: StrategiesService,
        strategyInstanceService: StrategyInstanceService,
        loginDataService: UserLoginDataService,
    ) {
        super(GITLAB_DESCRIPTOR, "gitlab-token", strategiesService, strategyInstanceService, loginDataService);
    }

    protected override getForgeUserId(loginDataData: object | null | undefined): string | undefined {
        return toForgeId(loginDataData?.["gitlab_id"]) ?? toForgeId(loginDataData?.["gitlabUserId"]);
    }

    protected override buildLoginDataData(user: ForgeUser, token: string): Record<string, any> {
        return { ...super.buildLoginDataData(user, token), gitlabUserId: Number(user.id) };
    }

    protected override mergeUpdatedLoginDataData(current: object, fresh: Record<string, any>): Record<string, any> {
        const merged = super.mergeUpdatedLoginDataData(current, fresh);
        delete merged["encryptedToken"];
        return merged;
    }

    override async getSyncDataForLoginData(
        loginData: UserLoginData,
    ): Promise<{ token: string | null; [key: string]: any }> {
        const token = loginData.data?.["token"];
        if (token) {
            return { token, type: "PAT" };
        }
        const legacy = loginData.data?.["encryptedToken"];
        if (typeof legacy !== "string" || !legacy) {
            return { token: null, type: "PAT" };
        }
        // throws (no token handed out) if GROPIUS_GITLAB_TOKEN_ENCRYPTION_KEY is missing or wrong
        const legacyToken = openLegacyGitlabToken(legacy);
        await this.migrateLegacyToken(loginData, legacyToken);
        return { token: legacyToken, type: "PAT" };
    }

    /**
     * Re-encrypts a legacy token with the login data encryption (stored as `token`) and adds the current id keys.
     * Only if the login data encryption is enabled (never downgrades to plaintext); failures are only logged.
     */
    private async migrateLegacyToken(loginData: UserLoginData, token: string): Promise<void> {
        if (!getLoginDataCipher().isEnabled) {
            return;
        }
        try {
            const id = this.getForgeUserId(loginData.data);
            const migrated: Record<string, any> = { ...loginData.data, token };
            delete migrated["encryptedToken"];
            if (id) {
                migrated["gitlab_id"] = id;
                migrated["gitlabUserId"] = Number(id);
            }
            loginData.data = migrated;
            await this.loginDataService.save(loginData);
            this.logger.log(`Re-encrypted the legacy GitLab token of login data ${loginData.id}`);
        } catch (err: any) {
            this.logger.warn(
                `Could not re-encrypt the legacy GitLab token of login data ${loginData.id}: ${err?.message ?? err}`,
            );
        }
    }

    override getImsUserTemplatedValuesForLoginData(
        loginData: UserLoginData,
        imsUserTemplateFields?: string[] | null,
    ): object {
        const usesIPraktikumId =
            imsUserTemplateFields?.includes(IPRAKTIKUM_GITLAB_USER_ID_FIELD) &&
            !imsUserTemplateFields.includes("gitlab_id");
        return usesIPraktikumId ? this.iPraktikumImsUserValues(loginData) : this.gitlabImsUserValues(loginData);
    }

    override async getImsUserTemplatedValueAlternativesForLoginData(loginData: UserLoginData): Promise<object[]> {
        return [this.gitlabImsUserValues(loginData), this.iPraktikumImsUserValues(loginData)];
    }

    private gitlabImsUserValues(loginData: UserLoginData): object {
        return {
            gitlab_id: this.getForgeUserId(loginData.data),
            username: loginData.data?.["username"],
            displayName: loginData.data?.["displayName"],
            email: loginData.data?.["email"],
        };
    }

    private iPraktikumImsUserValues(loginData: UserLoginData): object {
        const id = this.getForgeUserId(loginData.data);
        return {
            [IPRAKTIKUM_GITLAB_USER_ID_FIELD]: id ? Number(id) : undefined,
            username: loginData.data?.["username"],
            displayName: loginData.data?.["displayName"],
            email: loginData.data?.["email"],
        };
    }

    /**
     * Matches login data by numeric user id: `gitlab_id` (current) or `gitlabUserId` (legacy iPraktikum login data),
     * from the IMSUser field `gitlab_id` or `gitlab-user-id`.
     */
    override getLoginDataDataForImsUserTemplatedFields(imsUser: object): object[] {
        const id = toForgeId(imsUser["gitlab_id"]) ?? toForgeId(imsUser[IPRAKTIKUM_GITLAB_USER_ID_FIELD]);
        if (!id) {
            return [];
        }
        return [{ gitlab_id: id }, { gitlabUserId: Number(id) }];
    }

    override async getLoginDataDescription(loginData: UserLoginData): Promise<string> {
        return loginData.data?.["username"];
    }
}
