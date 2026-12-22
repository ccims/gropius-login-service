import { HttpException, HttpStatus, Injectable, Logger, type NestMiddleware } from "@nestjs/common";
import type { Request, Response } from "express";
import { LoginUserService } from "../model/services/login-user.service.js";
import { BackendUserService } from "./backend-user.service.js";
import Joi from "joi";
import { ActiveLoginService } from "../model/services/active-login.service.js";

const schema = Joi.object({
    username: Joi.string(),
    displayName: Joi.string(),
    email: Joi.string().allow("").optional(),
    csrf: Joi.string(),
    flow: Joi.string(),
});

type Data = {
    username: string;
    displayName: string;
    email?: string;
};

@Injectable()
export class RegisterCallbackService implements NestMiddleware {
    private readonly logger = new Logger(this.constructor.name);

    constructor(
        private readonly userService: LoginUserService,
        private readonly backendUserService: BackendUserService,
        private readonly activeLoginService: ActiveLoginService,
    ) {}

    /**
     * Register new user
     */
    async use(req: Request, res: Response) {
        // Validate input data
        const data: Data = await schema.validateAsync(req.body);
        if (data.email === "") delete data.email;

        // Get login data
        const activeLogin = await this.activeLoginService.findOneByOrFail({
            id: req.context.flow.getActiveLoginId(),
        });
        const loginData = await activeLogin.loginInstanceFor;
        if (!loginData) throw new Error("Login data not found for active login");

        // The account may have been linked to an existing user since the registration was started
        if (await loginData.user) {
            throw new HttpException(
                "This account is already linked to a Gropius user. Log in instead.",
                HttpStatus.BAD_REQUEST,
            );
        }

        // Check if username is still available
        const usernameCollisions = await this.userService.countBy({ username: data.username });
        if (usernameCollisions > 0) {
            throw new HttpException("Username is not available anymore", HttpStatus.BAD_REQUEST);
        }

        // Create new user
        const user = await this.backendUserService.createNewUser(data, false);

        // Link accounts
        await this.backendUserService.linkAccountToUser(user, loginData);
    }
}
