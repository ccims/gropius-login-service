import { Injectable, Logger } from "@nestjs/common";
import type { Request, Response } from "express";
import Joi from "joi";
import { OAuthHttpException } from "../errors/OAuthHttpException.js";
import { AuthClientService } from "../model/services/auth-client.service.js";

const schema = Joi.object({
    flow: Joi.string(),
    consent: Joi.bool(),
    csrf: Joi.string(),
});

type Data = {
    flow: string;
    consent: boolean;
};

@Injectable()
export class PromptCallbackService {
    private readonly logger = new Logger(this.constructor.name);

    constructor(private readonly authClientService: AuthClientService) {}

    /**
     * Handle prompt consent
     */
    async use(req: Request, res: Response) {
        // Validate input data
        const data: Data = await schema.validateAsync(req.body);

        // Consent required
        if (!data.consent) throw new OAuthHttpException("access_denied", "The user did not grant permission.");

        // Remember the consent, except for native apps: they have to ask each time
        const client = await this.authClientService.findAuthClient(req.context.flow.getRequest().clientId);
        if (!client?.isNativeApp) req.context.flow.setGranted();
    }
}
