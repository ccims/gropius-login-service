import { Injectable } from "@nestjs/common";
import { DataSource, Repository } from "typeorm";
import { UserLoginDataImsUser } from "../postgres/UserLoginDataImsUser.entity.js";
import { UserLoginData } from "../postgres/UserLoginData.entity.js";

@Injectable()
export class UserLoginDataImsUserService extends Repository<UserLoginDataImsUser> {
    constructor(private dataSource: DataSource) {
        super(UserLoginDataImsUser, dataSource.createEntityManager());
    }

    /**
     * Loads the login data an IMSUser is linked to, with an explicit query.
     *
     * Use this instead of the lazy relation {@link UserLoginDataImsUser.loginData} where loading may fail, e.g.
     * because a value cannot be decrypted: TypeORM's lazy relation loader leaves a derived promise without a
     * rejection handler, so every failure is also reported as an unhandled rejection. Here a failure only rejects
     * the returned promise.
     *
     * @param neo4jId The neo4j id of the IMSUser
     * @returns The login data, or `null` if the IMSUser is not linked to any login data
     */
    async findLoginDataOfImsUser(neo4jId: string): Promise<UserLoginData | null> {
        return this.manager
            .getRepository(UserLoginData)
            .createQueryBuilder("loginData")
            .innerJoin("loginData.imsUsers", "imsUser", "imsUser.neo4jId = :neo4jId", { neo4jId })
            .getOne();
    }
}
