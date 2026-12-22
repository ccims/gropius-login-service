import { StrategyInstance } from "../model/postgres/StrategyInstance.entity.js";
import { LoginState, UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { UserLoginDataService } from "../model/services/user-login-data.service.js";
import { Context } from "../util/Context.js";

/**
 * Finds the login data of an account that authenticated with a token, so that it is updated instead of duplicated.
 *
 * There may be several, as earlier versions added a new one each time. The one of the linking user comes first,
 * then valid ones.
 *
 * @param loginDataService The service to search with
 * @param strategyInstance The strategy instance the account authenticated with
 * @param match The data identifying the account, e.g. `{github_id: 1}`. Must not contain undefined values
 * @param context The context of the request
 * @returns The login data, undefined if the account is not known yet
 */
export async function findExistingLoginData(
    loginDataService: UserLoginDataService,
    strategyInstance: StrategyInstance,
    match: object,
    context: Context | undefined,
): Promise<UserLoginData | undefined> {
    const candidates = await loginDataService.findForStrategyWithDataContaining(strategyInstance, match);
    if (candidates.length <= 1) {
        return candidates[0];
    }
    const userId = context?.flow.isLinkFlow() ? context.auth.getUserId() : undefined;
    const scored = await Promise.all(
        candidates.map(async (loginData) => {
            const isOwn = userId !== undefined && (await loginData.user)?.id === userId;
            return { loginData, score: (isOwn ? 2 : 0) + (loginData.state == LoginState.VALID ? 1 : 0) };
        }),
    );
    return scored.sort((a, b) => b.score - a.score)[0].loginData;
}
