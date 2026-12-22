import { HttpException, HttpStatus, Injectable, Logger } from "@nestjs/common";
import { DataSource, EntityManager, Not } from "typeorm";
import { ActiveLogin } from "../model/postgres/ActiveLogin.entity.js";
import { LoginUser } from "../model/postgres/LoginUser.entity.js";
import { LoginState, UserLoginData } from "../model/postgres/UserLoginData.entity.js";
import { UserLoginDataImsUser } from "../model/postgres/UserLoginDataImsUser.entity.js";
import { BackendUserService } from "./backend-user.service.js";
import { ImsUserFindingService, NotAnImsUserError } from "./ims-user-finding.service.js";

/**
 * Deletes login data with everything that belongs to it, or nothing at all.
 */
@Injectable()
export class LoginDataDeletionService {
    private readonly logger = new Logger(LoginDataDeletionService.name);

    constructor(
        private readonly dataSource: DataSource,
        private readonly imsUserFindingService: ImsUserFindingService,
        private readonly backendUserService: BackendUserService,
    ) {}

    /**
     * Deletes the login data, its active logins and its IMS users.
     *
     * In the backend, the IMSUsers are unlinked from the GropiusUser, as the user no longer proves to own them.
     * An IMSUser that another login data of the same user stands for (e.g. OAuth and token for the same account)
     * stays linked and is moved to that login data.
     *
     * @param loginData The login data to delete
     * @throws {HttpException} 400 if the user could no longer log in, 502 if the backend cannot be asked
     */
    async delete(loginData: UserLoginData): Promise<void> {
        const user = await loginData.user;
        const replacements = await this.findReplacements(loginData, user);
        const unlinked: UserLoginDataImsUser[] = [];
        try {
            await this.dataSource.transaction(async (entityManager) => {
                await this.checkCanStillLogin(entityManager, loginData, user);

                const removedImsUsers: UserLoginDataImsUser[] = [];
                for (const imsUser of await entityManager.findBy(UserLoginDataImsUser, {
                    loginData: { id: loginData.id },
                })) {
                    const replacement = replacements.get(imsUser.neo4jId);
                    if (replacement) {
                        imsUser.loginData = Promise.resolve(replacement);
                        await entityManager.save(imsUser);
                    } else {
                        await entityManager.delete(UserLoginDataImsUser, { neo4jId: imsUser.neo4jId });
                        removedImsUsers.push(imsUser);
                    }
                }
                await entityManager.delete(ActiveLogin, { loginInstanceFor: { id: loginData.id } });
                await entityManager.delete(UserLoginData, { id: loginData.id });

                // last, as the transaction cannot undo it
                if (user?.neo4jId) {
                    await this.askBackend(async () => {
                        for (const imsUser of removedImsUsers) {
                            const linkedId = await this.backendUserService.getGropiusUserIdOfImsUser(imsUser.neo4jId);
                            if (linkedId === user.neo4jId) {
                                unlinked.push(imsUser);
                                await this.backendUserService.unlinkImsUser(imsUser.neo4jId);
                            }
                        }
                    });
                }
            });
        } catch (err: any) {
            await this.linkAgain(user, unlinked);
            throw err;
        }
    }

    /**
     * Finds the login data of the same user that stand for the IMS users of the login data to delete
     *
     * @returns Map of the neo4j id of the IMS user to the other login data, without those that have none
     */
    private async findReplacements(
        loginData: UserLoginData,
        user: LoginUser | null,
    ): Promise<Map<string, UserLoginData>> {
        const replacements = new Map<string, UserLoginData>();
        if (!user) {
            return replacements;
        }
        for (const { neo4jId } of await loginData.imsUsers) {
            const candidates = await this.askBackend(async () => {
                try {
                    return await this.imsUserFindingService.findLoginDataCandidatesForImsUser(neo4jId);
                } catch (err: any) {
                    if (err instanceof NotAnImsUserError) {
                        return [];
                    }
                    throw err;
                }
            });
            for (const { loginData: candidate } of candidates) {
                if (
                    candidate.id !== loginData.id &&
                    candidate.state == LoginState.VALID &&
                    (await candidate.user)?.id === user.id
                ) {
                    replacements.set(neo4jId, candidate);
                    break;
                }
            }
        }
        return replacements;
    }

    /**
     * Refuses to delete the last login data the user can log in with
     */
    private async checkCanStillLogin(
        entityManager: EntityManager,
        loginData: UserLoginData,
        user: LoginUser | null,
    ): Promise<void> {
        if (!user) {
            return;
        }
        // Two simultaneous deletions must not both see the other login data
        if (this.dataSource.options.type === "postgres") {
            await entityManager.findOne(LoginUser, {
                where: { id: user.id },
                lock: { mode: "pessimistic_write" },
            });
        }
        const loginCapable = {
            user: { id: user.id },
            state: LoginState.VALID,
            strategyInstance: { isLoginActive: true },
        };
        const isLoginCapable = await entityManager.existsBy(UserLoginData, { ...loginCapable, id: loginData.id });
        if (
            isLoginCapable &&
            !(await entityManager.existsBy(UserLoginData, { ...loginCapable, id: Not(loginData.id) }))
        ) {
            throw new HttpException(`Can't delete the only login-capable login data of a user`, HttpStatus.BAD_REQUEST);
        }
    }

    private async askBackend<T>(request: () => Promise<T>): Promise<T> {
        try {
            return await request();
        } catch (err: any) {
            this.logger.error("Backend request failed while deleting login data", err);
            throw new HttpException(
                "The account was not deleted, because the Gropius backend cannot be reached or refused the change. " +
                    "Try again later.",
                HttpStatus.BAD_GATEWAY,
            );
        }
    }

    /**
     * Restores the links in the backend after a failed deletion, as far as possible
     */
    private async linkAgain(user: LoginUser | null, imsUsers: UserLoginDataImsUser[]): Promise<void> {
        for (const imsUser of imsUsers) {
            try {
                await this.backendUserService.linkOneImsUserToGropiusUser(user, imsUser);
            } catch (err: any) {
                this.logger.error(
                    `Could not link IMSUser ${imsUser.neo4jId} to its user again after a failed deletion`,
                    err,
                );
            }
        }
    }
}
