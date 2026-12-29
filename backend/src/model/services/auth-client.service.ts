import { Injectable } from "@nestjs/common";
import { DataSource, Repository } from "typeorm";
import { AuthClient } from "../postgres/AuthClient.entity.js";
import { TokenScope } from "../../backend-services/token.service.js";
import { combineURL } from "../../util/utils.js";

@Injectable()
export class AuthClientService extends Repository<AuthClient> {
    constructor(private dataSource: DataSource) {
        super(AuthClient, dataSource.createEntityManager());
    }

    readonly defaultAuthClients: AuthClient[] = this.createDefaultAuthClients();

    private createDefaultAuthClients(): AuthClient[] {
        const gropiusAuthClient = new AuthClient();
        gropiusAuthClient.name = "Gropius auth client";
        gropiusAuthClient.redirectUrls = [combineURL("login", process.env.GROPIUS_ENDPOINT).toString()];
        gropiusAuthClient.id = "gropius-auth-client";
        gropiusAuthClient.isValid = true;
        gropiusAuthClient.validScopes = [
            TokenScope.BACKEND,
            TokenScope.LOGIN_SERVICE,
            TokenScope.LOGIN_SERVICE_REGISTER,
        ];
        gropiusAuthClient.isInternal = true;
        gropiusAuthClient.requiresSecret = false;

        const loginAuthClient = new AuthClient();
        loginAuthClient.name = "Login auth client";
        loginAuthClient.redirectUrls = [
            combineURL("auth/flow/account", process.env.GROPIUS_ENDPOINT).toString(),
            combineURL("auth/flow/update", process.env.GROPIUS_ENDPOINT).toString(),
        ];
        loginAuthClient.id = "login-auth-client";
        loginAuthClient.isValid = true;
        loginAuthClient.validScopes = [TokenScope.LOGIN_SERVICE_REGISTER, TokenScope.AUTH, TokenScope.LOGIN_SERVICE];
        loginAuthClient.isInternal = true;
        loginAuthClient.requiresSecret = false;

        const nativeClient = new AuthClient();
        // completes "Sign in to …?". Any program can use this client, so the name must not suggest a certain one
        nativeClient.name = "a program outside the browser";
        nativeClient.redirectUrls = ["http://127.0.0.1/callback", "http://localhost/callback", "http://[::1]/callback"];
        nativeClient.id = "gropius-native-client";
        nativeClient.isValid = true;
        nativeClient.validScopes = [TokenScope.BACKEND];
        nativeClient.isInternal = true;
        nativeClient.requiresSecret = false;
        nativeClient.isNativeApp = true;

        return [gropiusAuthClient, loginAuthClient, nativeClient];
    }

    async findAuthClient(id: string): Promise<AuthClient | undefined> {
        const defaultClient = this.defaultAuthClients.find((client) => client.id === id);
        if (defaultClient) {
            return defaultClient;
        } else {
            try {
                return await this.findOneBy({ id });
            } catch {
                return undefined;
            }
        }
    }
}
