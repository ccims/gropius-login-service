import { Body, Controller, Get, HttpException, HttpStatus, Logger, Param, Put, UseGuards } from "@nestjs/common";
import { ImsUserFindingService } from "../backend-services/ims-user-finding.service.js";
import { DefaultReturn } from "../util/default-return.dto.js";
import { UserLoginDataImsUser } from "../model/postgres/UserLoginDataImsUser.entity.js";
import { UserLoginDataImsUserService } from "../model/services/user-login-data-ims-user.js";
import { StrategiesService } from "../model/services/strategies.service.js";
import { CheckSyncSecretGuard } from "./check-sync-secret.guard.js";
import { GetImsTokenResult } from "./dto/get-ims-token.dto.js";
import { ApiBadRequestResponse, ApiBearerAuth, ApiOkResponse, ApiOperation, ApiParam, ApiTags } from "@nestjs/swagger";
import { OpenApiTag } from "../util/openapi-tag.js";
import { LinkImsUsersInputDto } from "./dto/link-ims-users-input.dto.js";
import { LoginState, UserLoginData } from "../model/postgres/UserLoginData.entity.js";

@Controller()
@UseGuards(CheckSyncSecretGuard)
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
    @ApiOperation({ summary: "Get the IMS token for a given IMS user id" })
    @ApiParam({ name: "id", description: "The neo4j id of the IMS user", required: true })
    @ApiOkResponse({ type: GetImsTokenResult })
    @ApiBadRequestResponse({ description: "Missing query parameter imsUser or failed to load referenced IMS user" })
    async getIMSToken(@Param("id") imsUserId: string): Promise<GetImsTokenResult> {
        if (!imsUserId || imsUserId.trim().length == 0) {
            throw new HttpException("Missing query parameter imsUser", HttpStatus.BAD_REQUEST);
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
            return {
                token: null,
                isImsUserKnown: false,
                message: "No ims user known for this id",
            };
        }
        const loginData = await imsUser.loginData;
        const primary = await this.getSyncDataIfAllowed(loginData);
        if (primary.data?.token) {
            return { ...primary.data, isImsUserKnown: true, message: null };
        }

        // The linked login data cannot provide a token (e.g. blocked, sync disabled for its strategy instance,
        // or no sync token). Other login data of the same user for the same IMS account may
        // (e.g. a PAT next to an OAuth login).
        const fallback = await this.getSyncDataFromOtherLoginData(imsUserId, loginData);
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
     * Gets the sync data (token) of a login data, if the login data and its strategy instance allow it:
     * the login data must be VALID (not blocked / not waiting for registration),
     * and the strategy instance must have sync enabled.
     *
     * @param loginData The login data to get the token for
     * @returns The sync data, or the reason why there is none
     */
    private async getSyncDataIfAllowed(
        loginData: UserLoginData,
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
            const data = await strategy.getSyncDataForLoginData(loginData);
            return { data, reason: data?.token ? undefined : "No sync token available for this ims user" };
        } catch (err: any) {
            this.logger.warn(`Error while getting the sync token of login data ${loginData.id}`, err);
            return { reason: "Error while getting the sync token" };
        }
    }

    /**
     * Searches login data of the same user that match the IMSUser (over all matching strategy instances)
     * and returns the first usable sync token.
     *
     * @param imsUserId The neo4j id of the IMSUser
     * @param linkedLoginData The login data the IMSUser is linked to (already tried)
     * @returns The sync data or null
     */
    private async getSyncDataFromOtherLoginData(
        imsUserId: string,
        linkedLoginData: UserLoginData,
    ): Promise<{ token: string | null; [key: string]: any } | null> {
        const userId = (await linkedLoginData.user)?.id;
        if (!userId) {
            return null;
        }
        let candidates: { loginData: UserLoginData }[];
        try {
            candidates = await this.imsUserFindingService.findLoginDataCandidatesForImsUser(imsUserId);
        } catch (err: any) {
            this.logger.warn(`Could not search alternative login data for ims user ${imsUserId}`, err);
            return null;
        }
        for (const { loginData } of candidates) {
            if (loginData.id == linkedLoginData.id || (await loginData.user)?.id != userId) {
                continue;
            }
            const result = await this.getSyncDataIfAllowed(loginData);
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
