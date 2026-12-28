import { Body, Controller, HttpCode, NotFoundException, Post, Req, Res, UnauthorizedException } from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Request, Response } from "express";
import { AuthCSRFService } from "../backend-services/x-auth-csrf.service.js";
import { ContextInitService } from "../backend-services/x-context-init.service.js";
import { AuthClientService } from "../model/services/auth-client.service.js";
import { DeviceAuthorizationService, formatUserCode } from "../model/services/device-authorization.service.js";
import { LoginUserService } from "../model/services/login-user.service.js";
import { AuthRateLimit } from "../util/AuthRateLimit.decorator.js";
import { DefaultReturn } from "../util/default-return.dto.js";
import { NoCors } from "../util/NoCors.decorator.js";
import { OpenApiTag } from "../util/openapi-tag.js";

/** What the page `/auth/flow/device` needs. The rate limit prevents that codes of others are found by trying. */
@Controller("auth/device")
@ApiTags(OpenApiTag.INTERNAL_API)
export class DeviceController {
    constructor(
        private readonly contextInitService: ContextInitService,
        private readonly authCSRFService: AuthCSRFService,
        private readonly userService: LoginUserService,
        private readonly authClientService: AuthClientService,
        private readonly deviceAuthorizationService: DeviceAuthorizationService,
    ) {}

    @Post("lookup")
    @HttpCode(200)
    @AuthRateLimit()
    @NoCors()
    @ApiOperation({ summary: "What the user has to know before approving the sign-in with a code" })
    async lookup(
        @Req() req: Request,
        @Res({ passthrough: true }) res: Response,
        @Body("user_code") userCode: unknown,
    ): Promise<{ userCode: string; clientName: string; username: string }> {
        await this.initContext(req, res);
        const entry = await this.deviceAuthorizationService.findPending(String(userCode));
        const client = entry && (await this.authClientService.findAuthClient(entry.clientId));
        if (!client?.isValid) {
            throw unknownCode();
        }
        const user = await this.userService.findOneByOrFail({ id: req.context.auth.getUserId() });
        return { userCode: formatUserCode(entry.userCode), clientName: client.name, username: user.username };
    }

    @Post("decision")
    @HttpCode(200)
    @AuthRateLimit()
    @NoCors()
    @ApiOperation({ summary: "Approve or reject the sign-in with a code" })
    async decide(
        @Req() req: Request,
        @Res({ passthrough: true }) res: Response,
        @Body("user_code") userCode: unknown,
        @Body("approved") approved: unknown,
    ): Promise<DefaultReturn> {
        await this.initContext(req, res);
        const activeLoginId = approved === true ? req.context.auth.getActiveLoginId() : undefined;
        if (!(await this.deviceAuthorizationService.decide(String(userCode), activeLoginId))) {
            throw unknownCode();
        }
        return new DefaultReturn("device/decision");
    }

    private async initContext(req: Request, res: Response) {
        await this.contextInitService.use(req, res);
        await this.authCSRFService.use(req, res);
        if (!req.context.auth.isAuthenticated()) {
            throw new UnauthorizedException("You are not logged in");
        }
    }
}

function unknownCode() {
    return new NotFoundException("This code is wrong, or it was used already or has expired");
}
