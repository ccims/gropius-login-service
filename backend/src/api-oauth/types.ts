import { TokenScope } from "../backend-services/token.service.js";

export interface OAuthAuthorizeRequest {
    state?: string;
    redirect: string;
    clientId: string;
    scope: TokenScope[];
    codeChallenge: string;
    codeChallengeMethod: string;
    responseType: "code";
}

export class DeviceAuthorizationResponse {
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
}

export class OauthTokenResponse {
    access_token: string;
    token_type: "bearer";
    expires_in: number;
    refresh_token?: string;
    scope: string;
}
