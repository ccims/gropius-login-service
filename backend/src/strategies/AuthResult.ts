import { UserLoginData } from "../model/postgres/UserLoginData.entity.js";

export enum FlowType {
    LOGIN = "LOGIN",
    REGISTER = "REG",
    REGISTER_WITH_SYNC = "REG_SYNC",
}

export interface AuthResult {
    dataActiveLogin: object;
    dataUserLoginData: object;
    /**
     * The existing login data the user authenticated with. Only set by strategies that need it to check the
     * credentials (e.g. a password), the others set {@link accountMatch}
     */
    loginData?: UserLoginData;
    /**
     * Identifies the account in {@link dataUserLoginData}, e.g. `{github_id: 1}`. Must not contain undefined values.
     * The login data containing it is used, or created if there is none
     */
    accountMatch?: object;
    /**
     * If set, the account must not be known yet; the message is shown if it is
     */
    alreadyKnownMessage?: string;
    mayRegister: boolean;
    noRegisterMessage?: string;
}
