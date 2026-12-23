import { Injectable, Logger } from "@nestjs/common";
import { DataSource } from "typeorm";
import { ActiveLogin } from "../model/postgres/ActiveLogin.entity.js";
import { UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { getUnreadableSecretFields, UnreadableTokenError } from "../util/login-data-encryption.js";
import { ActiveLoginService } from "../model/services/active-login.service.js";

/**
 * Data stored in `ActiveLogin.data` by OAuth strategies
 */
export interface OAuthActiveLoginData {
    accessToken: string;
    refreshToken?: string | null;
    /**
     * ISO 8601 date+time at which the access token expires.
     * Missing / null if the IMS did not report an expiration (e.g. classic GitHub OAuth app tokens)
     */
    expiresAt?: string | null;
}

/**
 * Configuration needed to refresh an OAuth access token at the token endpoint of the IMS
 */
export interface OAuthRefreshConfig {
    tokenUrl: string;
    clientId: string;
    clientSecret: string;
    /**
     * If given, sent as `redirect_uri` with the refresh request (GitLab documents it for the refresh grant)
     */
    redirectUri?: string;
    /**
     * Additional OAuth error codes of the token endpoint that mean the refresh token is unusable
     * (e.g. Gitea answers `unauthorized_client` when a refresh token is reused and revokes the grant)
     */
    additionalPermanentErrors?: string[];
    /**
     * Send the refresh request as JSON instead of form encoded (documented form for Atlassian)
     */
    jsonBody?: boolean;
}

/**
 * Error codes of a refresh response which mean that the refresh token is no longer usable
 * (RFC 6749 `invalid_grant`; GitHub answers `bad_refresh_token`).
 * Other errors (e.g. `invalid_client` after a misconfiguration) are treated as transient,
 * so that a configuration mistake does not invalidate all stored logins.
 */
const PERMANENT_REFRESH_ERRORS = ["invalid_grant", "bad_refresh_token"];

type RefreshResult =
    | { kind: "ok"; data: OAuthActiveLoginData }
    | { kind: "permanent"; reason: string }
    | { kind: "transient"; reason: string };

/**
 * Builds the data to store in an active login from the token response of an OAuth token endpoint.
 *
 * @param accessToken The access token
 * @param refreshToken The refresh token, if any
 * @param params The raw token response (used for `expires_in` / `created_at`)
 * @returns The data to store in `ActiveLogin.data`
 */
export function oauthActiveLoginDataFromTokenResponse(
    accessToken: string,
    refreshToken: string | undefined | null,
    params: Record<string, any> | undefined | null,
): OAuthActiveLoginData {
    let expiresAt: string | null = null;
    const expiresIn = parseInt(params?.["expires_in"], 10);
    if (!isNaN(expiresIn) && expiresIn > 0) {
        // GitLab returns `created_at` (unix seconds); everything else is relative to now
        const createdAtSeconds = parseInt(params?.["created_at"], 10);
        const base =
            !isNaN(createdAtSeconds) && Math.abs(createdAtSeconds * 1000 - Date.now()) < 5 * 60 * 1000
                ? createdAtSeconds * 1000
                : Date.now();
        expiresAt = new Date(base + expiresIn * 1000).toISOString();
    }
    return { accessToken, refreshToken: refreshToken || null, expiresAt };
}

/**
 * Hands out OAuth access tokens of active logins to the sync, refreshing them proactively if they are
 * (about to be) expired. Supports refresh token rotation: the new refresh token is persisted.
 * Active logins whose refresh token is rejected by the IMS are invalidated.
 *
 * Refreshes of one active login are serialized (in-process and, on Postgres, with a row lock),
 * as rotating refresh tokens may only be used once.
 */
@Injectable()
export class OAuthSyncTokenService {
    private readonly logger = new Logger(OAuthSyncTokenService.name);
    private readonly locks = new Map<string, Promise<unknown>>();

    constructor(
        private readonly activeLoginService: ActiveLoginService,
        private readonly dataSource: DataSource,
    ) {}

    /**
     * Minimum remaining lifetime of an access token handed out to the sync.
     * Tokens with less remaining lifetime are refreshed first.
     */
    private get refreshSkewMs(): number {
        const value = parseInt(process.env.GROPIUS_IMS_TOKEN_REFRESH_SKEW_MS, 10);
        return isNaN(value) ? 5 * 60 * 1000 : value;
    }

    /**
     * Returns a valid access token of the newest valid sync-enabled active login of the given login data.
     * Refreshes the token if needed and possible.
     *
     * @param loginData The login data for which to find a token
     * @param refreshConfig How to refresh tokens; null if the strategy cannot refresh
     * @param rejectedTokens Access tokens the IMS answered with 401: never returned, treated as expired
     * @returns The access token, or null if there is no usable token
     * @throws {UnreadableTokenError} If there is no usable token, because the current one cannot be decrypted
     */
    async getSyncToken(
        loginData: UserLoginData,
        refreshConfig: OAuthRefreshConfig | null,
        rejectedTokens: ReadonlySet<string> = new Set(),
    ): Promise<string | null> {
        const syncLogins = (await this.activeLoginService.findValidForLoginDataSortedByExpiration(loginData, true))
            .filter((login) => !!login.data?.["accessToken"])
            .sort((a, b) => b.created.getTime() - a.created.getTime());
        for (const login of syncLogins) {
            const token = await this.getUsableToken(login, refreshConfig, rejectedTokens);
            if (token) {
                return token;
            }
        }
        const newest = await this.activeLoginService.findOne({
            where: { loginInstanceFor: { id: loginData.id }, supportsSync: true },
            order: { created: "DESC" },
        });
        if (newest?.isValid && getUnreadableSecretFields(newest.data).length > 0) {
            throw new UnreadableTokenError();
        }
        return null;
    }

    private expiresAtOf(data: object): number | null {
        const expiresAt = data?.["expiresAt"];
        if (!expiresAt) {
            return null;
        }
        const parsed = typeof expiresAt === "number" ? expiresAt : Date.parse(expiresAt);
        return isNaN(parsed) ? null : parsed;
    }

    private async getUsableToken(
        login: ActiveLogin,
        refreshConfig: OAuthRefreshConfig | null,
        rejectedTokens: ReadonlySet<string>,
    ): Promise<string | null> {
        const expiresAt = this.expiresAtOf(login.data);
        const isRejected = rejectedTokens.has(login.data["accessToken"]);
        if (!isRejected && (expiresAt == null || expiresAt - Date.now() > this.refreshSkewMs)) {
            return login.data["accessToken"];
        }
        if (getUnreadableSecretFields(login.data).includes("refreshToken")) {
            // not invalidated: it works again if the old encryption key is restored
            return isRejected || expiresAt <= Date.now() ? null : login.data["accessToken"];
        }
        if (!refreshConfig || !login.data["refreshToken"]) {
            if (isRejected || expiresAt <= Date.now()) {
                this.logger.log(
                    `Sync token of active login ${login.id} expired or rejected and cannot be refreshed; invalidating`,
                );
                login.isValid = false;
                await this.activeLoginService.save(login);
                return null;
            }
            return login.data["accessToken"];
        }
        return this.withLock(login.id, () => this.refreshLocked(login.id, refreshConfig, rejectedTokens));
    }

    private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
        const previous = this.locks.get(key) ?? Promise.resolve();
        const current = previous.catch(() => undefined).then(fn);
        this.locks.set(key, current);
        try {
            return await current;
        } finally {
            if (this.locks.get(key) === current) {
                this.locks.delete(key);
            }
        }
    }

    private async refreshLocked(
        activeLoginId: string,
        refreshConfig: OAuthRefreshConfig,
        rejectedTokens: ReadonlySet<string>,
    ): Promise<string | null> {
        const lockSupported = this.dataSource.options.type === "postgres";
        return this.dataSource.transaction(async (entityManager) => {
            const repository = entityManager.getRepository(ActiveLogin);
            const login = await repository.findOne({
                where: { id: activeLoginId },
                ...(lockSupported ? { lock: { mode: "pessimistic_write" as const } } : {}),
            });
            if (!login || !login.isValid || !login.data?.["accessToken"]) {
                return null;
            }
            // Another request may have refreshed the token while waiting for the lock
            const expiresAt = this.expiresAtOf(login.data);
            const isRejected = rejectedTokens.has(login.data["accessToken"]);
            if (!isRejected && (expiresAt == null || expiresAt - Date.now() > this.refreshSkewMs)) {
                return login.data["accessToken"];
            }
            // What to hand out if the token cannot be refreshed
            const isStillUsable = !isRejected && expiresAt > Date.now();
            const refreshToken = login.data["refreshToken"];
            if (!refreshToken) {
                return isStillUsable ? login.data["accessToken"] : null;
            }

            this.logger.log(`Refreshing sync token of active login ${activeLoginId}`);
            const result = await this.refresh(refreshConfig, refreshToken);
            switch (result.kind) {
                case "ok":
                    login.data = {
                        ...login.data,
                        ...result.data,
                        // keep the old refresh token if the IMS does not rotate
                        refreshToken: result.data.refreshToken || refreshToken,
                    };
                    await repository.save(login);
                    return result.data.accessToken;
                case "permanent":
                    this.logger.warn(
                        `Refresh token of active login ${activeLoginId} was rejected (${result.reason}); invalidating`,
                    );
                    login.isValid = false;
                    await repository.save(login);
                    return null;
                case "transient":
                    this.logger.warn(`Refreshing sync token of active login ${activeLoginId} failed: ${result.reason}`);
                    return isStillUsable ? login.data["accessToken"] : null;
            }
        });
    }

    private async refresh(config: OAuthRefreshConfig, refreshToken: string): Promise<RefreshResult> {
        const params: Record<string, string> = {
            grant_type: "refresh_token",
            refresh_token: refreshToken,
            client_id: config.clientId,
            client_secret: config.clientSecret,
        };
        if (config.redirectUri) {
            params["redirect_uri"] = config.redirectUri;
        }
        let response: Response;
        try {
            response = await fetch(config.tokenUrl, {
                method: "POST",
                headers: {
                    "Content-Type": config.jsonBody ? "application/json" : "application/x-www-form-urlencoded",
                    Accept: "application/json",
                },
                body: config.jsonBody ? JSON.stringify(params) : new URLSearchParams(params),
                // never send the client secret and refresh token to wherever a redirect points
                redirect: "error",
                signal: AbortSignal.timeout(30 * 1000),
            });
        } catch (err: any) {
            return { kind: "transient", reason: `request failed: ${err?.message ?? err}` };
        }
        const text = await response.text();
        let payload: Record<string, any> = {};
        try {
            payload = JSON.parse(text);
        } catch {
            // GitHub answers form encoded if the Accept header is ignored
            payload = Object.fromEntries(new URLSearchParams(text));
        }
        const error = payload?.["error"];
        if (!response.ok || error || !payload?.["access_token"]) {
            const reason = `HTTP ${response.status}${error ? `, error ${error}` : ""}`;
            if (PERMANENT_REFRESH_ERRORS.includes(error) || config.additionalPermanentErrors?.includes(error)) {
                return { kind: "permanent", reason };
            }
            return { kind: "transient", reason };
        }
        return {
            kind: "ok",
            data: oauthActiveLoginDataFromTokenResponse(payload["access_token"], payload["refresh_token"], payload),
        };
    }
}
