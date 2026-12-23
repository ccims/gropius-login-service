import { Injectable } from "@nestjs/common";
import { DataSource, type EntityManager } from "typeorm";
import { StrategyInstance } from "../model/postgres/StrategyInstance.entity.js";
import { KeyedMutex } from "../util/KeyedMutex.js";

/**
 * Serializes everything that searches for the login data of an account and creates it if there is none.
 * Without it, simultaneous requests all find none, and each adds an entry.
 */
@Injectable()
export class AccountLockService {
    private readonly mutex = new KeyedMutex();

    constructor(private readonly dataSource: DataSource) {}

    /**
     * Runs the action in a transaction while no other one runs for the same account.
     *
     * Waiting requests of this process wait before the transaction, so that they hold no database connection. An
     * advisory lock (released with the transaction) covers other processes.
     *
     * @param instance The strategy instance the account authenticated with
     * @param match The data identifying the account, see {@link AuthResult.accountMatch}
     * @param action Must do all its database access with the given manager, and should not wait for anything else
     * @returns The result of the action
     */
    run<T>(instance: StrategyInstance, match: object, action: (manager: EntityManager) => Promise<T>): Promise<T> {
        const key = JSON.stringify([instance.id, match]);
        return this.mutex.run(key, () =>
            this.dataSource.transaction(async (manager) => {
                if (this.dataSource.options.type === "postgres") {
                    // a separate statement: the queries after it see what the previous holder committed
                    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
                }
                return action(manager);
            }),
        );
    }
}
