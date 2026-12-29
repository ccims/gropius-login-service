import { Body, Controller, Get, HttpException, HttpStatus, Logger, Param, Put, Query, UseGuards } from "@nestjs/common";
import { SkipThrottle } from "@nestjs/throttler";
import {
    ImsUserFindingService,
    NotAnImsUserError,
    type ImsUserWithDetail,
} from "../backend-services/ims-user-finding.service.js";
import { DefaultReturn } from "../util/default-return.dto.js";
import { UserLoginDataImsUser } from "../model/postgres/UserLoginDataImsUser.entity.js";
import { UserLoginDataImsUserService } from "../model/services/user-login-data-ims-user.js";
import { StrategiesService } from "../model/services/strategies.service.js";
import { CheckSyncSecretGuard } from "./check-sync-secret.guard.js";
import { GetImsTokenResult } from "./dto/get-ims-token.dto.js";
import {
    ApiBadRequestResponse,
    ApiBearerAuth,
    ApiOkResponse,
    ApiOperation,
    ApiParam,
    ApiQuery,
    ApiTags,
} from "@nestjs/swagger";
import { OpenApiTag } from "../util/openapi-tag.js";
import { LinkImsUsersInputDto } from "./dto/link-ims-users-input.dto.js";
import { LoginState, UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { InstanceConfigError } from "../strategies/token-check.js";
import { getUnreadableSecretFields, UnreadableTokenError } from "../util/login-data-encryption.js";

const UNREADABLE_TOKEN_MESSAGE =
    "The stored token of the ims user cannot be decrypted (encryption key changed?), " +
    "its owner has to link the account again";

/**
 * Reason for an IMSUser that exists in Gropius but is not linked to any login data of the login service.
 */
const NOT_LINKED_MESSAGE =
    "The ims user is not linked to any login data " +
    "(link its IMS account to a Gropius user in the login service, e.g. as sync account)";

@Controller()
@UseGuards(CheckSyncSecretGuard)
// Only reachable with the sync API secret (checked by the guard); the sync engines call it once per IMS user and
// cycle, which the global per-IP limit would throttle
@SkipThrottle()
@ApiTags(OpenApiTag.SYNC_API)
@ApiBearerAuth(OpenApiTag.SYNC_API)
export class SyncImsUserController {
    private readonly logger = new Logger(SyncImsUserController.name);
    constructor(
        private readonly imsUserService: UserLoginDataImsUserService,
        private readonly strategyService: StrategiesService,
        private readonly imsUserFindingService: ImsUserFindingService,
    ) {}

    @Get("get-ims-token/:id")
    @ApiOperation({ summary: "Get the IMS token for a given IMS user id, to be used for the given IMS" })
    @ApiParam({ name: "id", description: "The neo4j id of the IMS user", required: true })
    @ApiQuery({
        name: "imsId",
        description:
            "The neo4j id of the IMS the token will be used for. " +
            "The IMS user must belong to this IMS, and the IMS must match the strategy instance of the token.",
        required: true,
    })
    @ApiOkResponse({ type: GetImsTokenResult })
    @ApiBadRequestResponse({
        description: "Missing IMS user id or query parameter imsId, or failed to load referenced IMS user",
    })
    async getIMSToken(@Param("id") imsUserId: string, @Query("imsId") imsId: unknown): Promise<GetImsTokenResult> {
        if (!imsUserId || imsUserId.trim().length == 0) {
            throw new HttpException(
                { token: null, isImsUserKnown: false, message: "Missing ims user id" },
                HttpStatus.BAD_REQUEST,
            );
        }
        if (typeof imsId !== "string" || imsId.trim().length == 0) {
            throw new HttpException(
                { token: null, isImsUserKnown: false, message: "Missing query parameter imsId" },
                HttpStatus.BAD_REQUEST,
            );
        }
        let imsUser: UserLoginDataImsUser;
        try {
            imsUser = await this.imsUserService.findOneBy({
                neo4jId: imsUserId,
            });
        } catch (err: any) {
            this.logger.warn("Error loading imsuser by neo4jId", err);
            throw new HttpException("Could not load ims user by id; Check the id syntax", HttpStatus.BAD_REQUEST);
        }
        if (!imsUser) {
            return this.getResultForUnlinkedImsUser(imsUserId, imsId.trim());
        }

        // The token must only be handed out for the IMS the IMSUser belongs to,
        // and only if that IMS is the one the strategy instance of the token is responsible for (same host / API URL).
        let imsUserDetail: ImsUserWithDetail;
        try {
            imsUserDetail = await this.imsUserFindingService.loadImsUserDetail(imsUserId);
        } catch (err: any) {
            this.logger.warn(`Could not load ims user ${imsUserId} from the backend: ${err?.message ?? err}`);
            return {
                token: null,
                isImsUserKnown: true,
                message: "Could not verify the IMS of the ims user",
            };
        }
        if (imsUserDetail.ims?.id !== imsId.trim()) {
            this.logger.warn(
                `Refused token of ims user ${imsUserId} for IMS ${imsId}: the user belongs to another IMS`,
            );
            return {
                token: null,
                isImsUserKnown: true,
                message: "The ims user does not belong to the given IMS",
            };
        }

        let loginData: UserLoginData | null;
        try {
            // Explicit query, not the lazy relation `imsUser.loginData`: a failure of the lazy loader is also reported
            // as an unhandled rejection (with a stack trace) on every request
            loginData = await this.imsUserService.findLoginDataOfImsUser(imsUserId);
        } catch (err: any) {
            // fail closed with a reason
            this.logger.warn(`Could not load the login data of ims user ${imsUserId}: ${err?.message ?? err}`);
            return {
                token: null,
                isImsUserKnown: true,
                message: "Could not load the login data of the ims user",
            };
        }
        if (!loginData) {
            return { token: null, isImsUserKnown: false, message: NOT_LINKED_MESSAGE };
        }
        const consentCache = new Map<string, Promise<string | undefined>>();
        const primary = await this.getSyncDataIfAllowed(loginData, imsUserDetail.ims, consentCache);
        if (primary.data?.token) {
            return { ...primary.data, isImsUserKnown: true, message: null };
        }

        // The linked login data cannot provide a token (e.g. blocked, sync disabled for its strategy instance,
        // or no sync token). Other login data of the same user for the same IMS account may
        // (e.g. a PAT next to an OAuth login).
        const fallback = await this.getSyncDataFromOtherLoginData(imsUserId, imsUserDetail, loginData, consentCache);
        if (fallback?.token) {
            return { ...fallback, isImsUserKnown: true, message: null };
        }
        return {
            ...(primary.data ?? {}),
            token: null,
            isImsUserKnown: true,
            message: primary.reason ?? "No sync token available for this ims user",
        };
    }

    /**
     * Answer for an IMSUser that is not linked to any login data. Asks the backend whether the id is an IMSUser at
     * all, so that the reason is accurate: an IMSUser that exists in Gropius (e.g. created by an import) but whose
     * IMS account nobody linked in the login service is not reported as an unknown id.
     *
     * @param imsUserId The neo4j id of the IMSUser
     * @param imsId The neo4j id of the IMS the token was requested for
     * @returns The result without token (`isImsUserKnown: false`)
     */
    private async getResultForUnlinkedImsUser(imsUserId: string, imsId: string): Promise<GetImsTokenResult> {
        let message: string;
        try {
            const imsUserDetail = await this.imsUserFindingService.loadImsUserDetail(imsUserId);
            message =
                imsUserDetail.ims?.id === imsId ? NOT_LINKED_MESSAGE : "The ims user does not belong to the given IMS";
        } catch (err: any) {
            if (err instanceof NotAnImsUserError) {
                message = "No ims user known for this id";
            } else {
                this.logger.warn(`Could not load ims user ${imsUserId} from the backend: ${err?.message ?? err}`);
                message = "No login data is linked to this ims user id (could not check the id with the backend)";
            }
        }
        return { token: null, isImsUserKnown: false, message };
    }

    /**
     * Gets the sync data (token) of a login data, if the login data and its strategy instance allow it:
     * the login data must be VALID (not blocked / not waiting for registration),
     * the strategy instance must have sync enabled,
     * the strategy instance must be responsible for the IMS the token is used for,
     * and the Gropius user owning the login data must have allowed syncing others' content on the IMS
     * (`CAN_SYNC_OTHERS`): the sync writes the content of all users through this token.
     *
     * @param loginData The login data to get the token for
     * @param ims The IMS the token will be used for
     * @param consentCache Consent check results per Gropius user id (one request)
     * @returns The sync data, or the reason why there is none
     */
    private async getSyncDataIfAllowed(
        loginData: UserLoginData,
        ims: ImsUserWithDetail["ims"],
        consentCache: Map<string, Promise<string | undefined>>,
    ): Promise<{ data?: { token: string | null; [key: string]: any }; reason?: string }> {
        if (loginData.state != LoginState.VALID) {
            return { reason: `Login data of the ims user is not valid (state ${loginData.state})` };
        }
        const strategyInstance = await loginData.strategyInstance;
        if (!strategyInstance.isSyncActive) {
            return { reason: "Sync is not active for the strategy instance of the ims user" };
        }
        const strategy = this.strategyService.getStrategyByName(strategyInstance.type);
        if (!strategy?.canSync) {
            return { reason: "The strategy of the ims user cannot sync" };
        }
        try {
            strategy.getImsUrlConstraintsForStrategyInstance(strategyInstance);
        } catch (err: any) {
            // such an instance matches no IMS, but that is not what has to be fixed
            if (err instanceof InstanceConfigError) {
                return { reason: err.message };
            }
        }
        if (!(await this.imsUserFindingService.doesInstanceMatchIms(strategyInstance, ims))) {
            this.logger.warn(
                `Refused token of login data ${loginData.id}: strategy instance ${strategyInstance.id} ` +
                    `does not match IMS ${ims.id}`,
            );
            return { reason: "The strategy instance of the ims user does not match the given IMS" };
        }
        const consentRefusal = await this.checkSyncOthersConsent(loginData, ims.id, consentCache);
        if (consentRefusal) {
            return { reason: consentRefusal };
        }
        try {
            const data = await strategy.getSyncDataForLoginData(loginData);
            if (!data?.token && getUnreadableSecretFields(loginData.data).length > 0) {
                return { data, reason: UNREADABLE_TOKEN_MESSAGE };
            }
            if (data?.token) {
                return { data };
            }
            return {
                data,
                reason:
                    strategy.getMissingSecretMessage(strategyInstance) ??
                    data?.message ??
                    "No sync token available for this ims user",
            };
        } catch (err: any) {
            if (err instanceof UnreadableTokenError) {
                return { reason: UNREADABLE_TOKEN_MESSAGE };
            }
            this.logger.warn(`Error while getting the sync token of login data ${loginData.id}`, err);
            return { reason: "Error while getting the sync token" };
        }
    }

    /**
     * Checks that the Gropius user owning the login data is in the sync-others consent set of the IMS
     * (`IMS.syncOthersAllowedBy`). Fails closed if the backend cannot answer.
     *
     * @param loginData The login data whose token would be handed out
     * @param imsId The neo4j id of the IMS
     * @param consentCache Results per Gropius user id (one request)
     * @returns `undefined` if allowed, else the reason for the refusal
     */
    private async checkSyncOthersConsent(
        loginData: UserLoginData,
        imsId: string,
        consentCache: Map<string, Promise<string | undefined>>,
    ): Promise<string | undefined> {
        const gropiusUserId = (await loginData.user)?.neo4jId;
        if (!gropiusUserId) {
            return "The ims user is not linked to a Gropius user, so syncing others' content cannot be allowed";
        }
        let result = consentCache.get(gropiusUserId);
        if (!result) {
            result = this.imsUserFindingService.isSyncOthersAllowedOnIms(imsId, gropiusUserId).then(
                (allowed) => {
                    if (allowed) {
                        return undefined;
                    }
                    this.logger.warn(
                        `Refused token of login data ${loginData.id}: Gropius user ${gropiusUserId} ` +
                            `has not allowed syncing others' content on IMS ${imsId}`,
                    );
                    return (
                        "The owner of this IMS user has not allowed syncing others' content " +
                        "on this IMS (CAN_SYNC_OTHERS)"
                    );
                },
                (err: any) => {
                    this.logger.warn(
                        `Could not check the sync consent of Gropius user ${gropiusUserId} on IMS ${imsId}: ` +
                            `${err?.message ?? err}`,
                    );
                    return "Could not verify that the owner of this IMS user allowed syncing others' content";
                },
            );
            consentCache.set(gropiusUserId, result);
        }
        return result;
    }

    /**
     * Searches login data of the same user that match the IMSUser (over all matching strategy instances)
     * and returns the first usable sync token.
     *
     * @param imsUserId The neo4j id of the IMSUser
     * @param imsUserDetail The IMSUser with its IMS (already checked to be the requested IMS)
     * @param linkedLoginData The login data the IMSUser is linked to (already tried)
     * @returns The sync data or null
     */
    private async getSyncDataFromOtherLoginData(
        imsUserId: string,
        imsUserDetail: ImsUserWithDetail,
        linkedLoginData: UserLoginData,
        consentCache: Map<string, Promise<string | undefined>>,
    ): Promise<{ token: string | null; [key: string]: any } | null> {
        const userId = (await linkedLoginData.user)?.id;
        if (!userId) {
            return null;
        }
        let candidates: { loginData: UserLoginData }[];
        try {
            candidates = await this.imsUserFindingService.findLoginDataCandidatesForImsUser(imsUserId, imsUserDetail);
        } catch (err: any) {
            this.logger.warn(`Could not search alternative login data for ims user ${imsUserId}`, err);
            return null;
        }
        for (const { loginData } of candidates) {
            if (loginData.id == linkedLoginData.id || (await loginData.user)?.id != userId) {
                continue;
            }
            const result = await this.getSyncDataIfAllowed(loginData, imsUserDetail.ims, consentCache);
            if (result.data?.token) {
                return result.data;
            }
        }
        return null;
    }

    //todo: make endpoint accept list of ims users to be linked all at once in order to optimize finding
    @Put("link-ims-users")
    @ApiOperation({ summary: "Link IMS users to the system" })
    @ApiOkResponse({ type: DefaultReturn })
    async linkIMSUser(@Body() input: LinkImsUsersInputDto): Promise<DefaultReturn> {
        LinkImsUsersInputDto.check(input);
        for (const imsUserId of input.imsUserIds) {
            // One IMSUser that cannot be linked (e.g. ambiguous matches, backend errors) must not make the
            // request fail for all others; the sync does not handle errors of this endpoint.
            try {
                await this.imsUserFindingService.createAndLinkSingleImsUser(imsUserId);
            } catch (err: any) {
                this.logger.warn(`Could not link ims user ${imsUserId}: ${err?.message ?? err}`);
            }
        }
        return new DefaultReturn("linkIMSUser");
    }
}
