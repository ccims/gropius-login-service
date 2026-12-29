import { Injectable } from "@nestjs/common";
import { DataSource, type EntityManager, Repository } from "typeorm";
import { StrategyInstance } from "../postgres/StrategyInstance.entity.js";
import { LoginState, UserLoginData } from "../postgres/UserLoginData.entity.js";

@Injectable()
export class UserLoginDataService extends Repository<UserLoginData> {
    constructor(private dataSource: DataSource) {
        super(UserLoginData, dataSource.createEntityManager());
    }

    public async findForStrategyWithDataContaining(
        strategyInstance: StrategyInstance,
        data: object,
        manager: EntityManager = this.manager,
    ): Promise<UserLoginData[]> {
        return manager
            .createQueryBuilder(UserLoginData, "loginData")
            .where(`"strategyInstanceId" = :instanceId`, {
                instanceId: strategyInstance.id,
            })
            .andWhere(`"data" @> :data`, { data })
            .getMany();
    }

    /**
     * Makes the user the owner of the login data, unless it already has another one. Checked and set in one statement,
     * so of several users only one can succeed. Does nothing if the user already is the owner.
     *
     * @returns `true` if the login data now belongs to the user
     */
    public async claimForUser(
        loginDataId: string,
        userId: string,
        manager: EntityManager = this.manager,
    ): Promise<boolean> {
        const result = await manager
            .createQueryBuilder()
            .update(UserLoginData)
            .set({ user: { id: userId } as any })
            .where(`"id" = :loginDataId AND ("userId" IS NULL OR "userId" = :userId)`, { loginDataId, userId })
            .execute();
        return result.affected === 1;
    }

    /**
     * Makes login data valid whose registration is completed. Other states are kept, e.g. blocked ones.
     */
    public async completeRegistration(loginDataId: string, manager: EntityManager = this.manager): Promise<void> {
        await manager.update(
            UserLoginData,
            { id: loginDataId, state: LoginState.WAITING_FOR_REGISTER },
            { state: LoginState.VALID },
        );
    }

    public async findForStrategyAndUsernameWithDataContaining(
        strategyInstance: StrategyInstance,
        data: object,
        username: string,
    ): Promise<UserLoginData[]> {
        return this.createQueryBuilder("loginData")
            .leftJoinAndSelect(`loginData.user`, "user")
            .where(`user.username = :username`, { username })
            .andWhere(`"strategyInstanceId" = :instanceId`, {
                instanceId: strategyInstance.id,
            })
            .andWhere(`"data" @> :data`, { data })
            .getMany();
    }
}
