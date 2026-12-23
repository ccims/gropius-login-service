import type { EntityManager } from "typeorm";
import { AuthException } from "../errors/AuthException.js";
import { StrategyInstance } from "../model/postgres/StrategyInstance.entity.js";
import { LoginState, UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { UserLoginDataService } from "../model/services/user-login-data.service.js";
import { Context } from "../util/Context.js";

const STATE_SCORE = { [LoginState.VALID]: 2, [LoginState.BLOCKED]: 1, [LoginState.WAITING_FOR_REGISTER]: 0 };

/**
 * Finds the login data of an account that authenticated, so that it is used instead of adding another one.
 *
 * There may be several, as earlier versions could add more than one. When linking, the one of the linking user comes
 * first, then valid ones.
 *
 * @param loginDataService The service to search with
 * @param strategyInstance The strategy instance the account authenticated with
 * @param match The data identifying the account, e.g. `{github_id: 1}`. Must not contain undefined values
 * @param context The context of the request
 * @param manager The manager of the transaction that also creates or changes the login data
 * @returns The login data, undefined if the account is not known yet
 * @throws {AuthException} If it is not clear who logs in, as the account belongs to several users
 */
export async function findExistingLoginData(
    loginDataService: UserLoginDataService,
    strategyInstance: StrategyInstance,
    match: object,
    context: Context,
    manager: EntityManager,
): Promise<UserLoginData | undefined> {
    const candidates = await loginDataService.findForStrategyWithDataContaining(strategyInstance, match, manager);
    if (candidates.length <= 1) {
        return candidates[0];
    }
    const userId = context.flow.isLinkFlow() ? context.auth.getUserId() : undefined;
    const scored: { loginData: UserLoginData; score: number }[] = [];
    const ownerIds = new Set<string>();
    for (const loginData of candidates) {
        const ownerId = (await loginData.user)?.id;
        if (ownerId) {
            ownerIds.add(ownerId);
        }
        const isOwn = userId !== undefined && ownerId === userId;
        scored.push({ loginData, score: (isOwn ? 3 : 0) + STATE_SCORE[loginData.state] });
    }
    if (userId === undefined && ownerIds.size > 1) {
        throw new AuthException(
            "This account is linked to several Gropius users. Log in another way, and remove it from all but one.",
            strategyInstance.id,
        );
    }
    return scored.sort((a, b) => b.score - a.score)[0].loginData;
}
