import { Body, Controller, HttpCode, Post } from "@nestjs/common";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { TokenScope, TokenService } from "../backend-services/token.service.js";
import { OAuthHttpException } from "../errors/OAuthHttpException.js";
import { AuthClientService } from "../model/services/auth-client.service.js";
import {
    DEVICE_CODE_LIFETIME_MS,
    DeviceAuthorizationService,
    formatUserCode,
} from "../model/services/device-authorization.service.js";
import { AuthRateLimit } from "../util/AuthRateLimit.decorator.js";
import { OpenApiTag } from "../util/openapi-tag.js";
import { combineURL, ms2s } from "../util/utils.js";
import { DeviceAuthorizationResponse } from "./types.js";

@Controller()
@ApiTags(OpenApiTag.OAUTH_API)
export class DeviceAuthorizationController {
    constructor(
        private readonly authClientService: AuthClientService,
        private readonly tokenService: TokenService,
        private readonly deviceAuthorizationService: DeviceAuthorizationService,
    ) {}

    @Post("device_authorization")
    @HttpCode(200)
    @AuthRateLimit()
    @ApiOperation({ summary: "Start a sign-in with a code the user enters in a browser (RFC 8628)" })
    @ApiOkResponse({ type: DeviceAuthorizationResponse })
    async start(@Body() body: { client_id?: unknown; scope?: unknown }): Promise<DeviceAuthorizationResponse> {
        const client =
            typeof body?.client_id === "string"
                ? await this.authClientService.findAuthClient(body.client_id)
                : undefined;
        if (!client?.isValid) {
            throw new OAuthHttpException("invalid_client", "Client unknown or unauthorized");
        }
        if (!client.allowsDeviceFlow) {
            throw new OAuthHttpException("unauthorized_client", "The client may not use device codes");
        }

        const { entry, deviceCode } = await this.deviceAuthorizationService.start(
            client.id,
            this.readScope(body.scope, client.validScopes),
        );
        const userCode = formatUserCode(entry.userCode);
        const page = combineURL("auth/flow/device", process.env.GROPIUS_ENDPOINT).toString();
        return {
            device_code: deviceCode,
            user_code: userCode,
            verification_uri: page,
            verification_uri_complete: `${page}?user_code=${userCode}`,
            expires_in: ms2s(DEVICE_CODE_LIFETIME_MS),
            interval: entry.interval,
        };
    }

    private readScope(input: unknown, validScopes: TokenScope[]): TokenScope[] {
        const scope = (typeof input === "string" ? input : "").split(" ").filter(Boolean) as TokenScope[];
        try {
            this.tokenService.verifyScope(scope);
        } catch (error: any) {
            throw new OAuthHttpException("invalid_scope", error.message);
        }
        if (scope.some((entry) => !validScopes.includes(entry))) {
            throw new OAuthHttpException("invalid_scope", "Requested scope not valid for client");
        }
        return scope;
    }
}
