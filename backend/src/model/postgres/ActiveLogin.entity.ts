import { ApiHideProperty } from "@nestjs/swagger";
import { loginDataEncryptionTransformer, reportUnreadableSecrets } from "../../util/login-data-encryption.js";
import { AfterLoad, Column, Entity, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from "typeorm";
import { StrategyInstance } from "./StrategyInstance.entity.js";
import { UserLoginData } from "./UserLoginData.entity.js";

/**
 * Entity representing a single login event by one user using a specific strategy.
 *
 * This object contains the data specific to this login event (e.g. tokens, ...).
 * It also saves the login time and other meta data needed to keep track of the login.
 *
 * It can be invalidated by flag or expiration date
 */
@Entity()
export class ActiveLogin {
    constructor(usedStrategyInstance: StrategyInstance) {
        this.usedStrategyInstance = Promise.resolve(usedStrategyInstance);
        this.created = new Date();
        this.expires = this.created;
        this.extendExpiration();
        this.isValid = true;
    }

    /**
     * The unique ID of this active login
     *
     * @example 12345678-90ab-cdef-fedc-ab0987654321
     */
    @PrimaryGeneratedColumn("uuid")
    id: string;

    /**
     * The date+time at which the user logged in, creating this event.
     * Can be the time the authentication request was submitted or the time the access token was retrieved
     */
    @Column()
    created: Date;

    /**
     * This login should be considered *invalid* on any date+time AFTER this.
     * This is to ensure logout and time restrict registration etc.
     */
    @Column()
    expires: Date;

    /**
     * Whether this login is valid to be used.
     *
     * If `false` it should be considered *invalid* (just like expired) and no new tokens issued for it.
     * @example true
     */
    @Column()
    isValid: boolean;

    /**
     * Whether this login events data can be used for sync by the sync service.
     * Should be `true` for logins created with REGISTER_SYNC function, `false` otherwise
     *
     * If `true`, the data (e.g. the token) will be passed to tke sync service
     * upon request for a IMSUser to be used to write onto that IMS in the users name
     *
     * If `false`, this login will be skipped in te search for a token.
     *
     * @example false
     */
    @Column()
    supportsSync: boolean;

    /**
     * Data which needs to be stored on a per-login basis (e.g. issued tokens from auth provider)
     */
    @Column("jsonb", { transformer: loginDataEncryptionTransformer })
    @ApiHideProperty()
    data: object = {};

    /**
     * The strategy instance that this login event used
     *
     * May not be null, must be set on creation.
     */
    @ManyToOne(() => StrategyInstance)
    @ApiHideProperty()
    usedStrategyInstance: Promise<StrategyInstance>;

    /**
     * The `loginData` that represents the authentication of a user using one strategy.
     * This login event is one event instance of this authentication.
     *
     * Should be set as soon as possible and should not be changed afterwards.
     */
    @ManyToOne(() => UserLoginData, (loginData) => loginData.loginsUsingThis, {
        nullable: true,
    })
    @JoinColumn({ name: "loginInstanceForId" })
    @ApiHideProperty()
    loginInstanceFor: Promise<UserLoginData | null>;

    get isExpired() {
        return this.expires <= new Date();
    }

    extendExpiration() {
        const max = this.created.getTime() + parseInt(process.env.GROPIUS_ACTIVE_LOGIN_MAX_EXPIRATION_TIME_MS);
        const goal = new Date().getTime() + parseInt(process.env.GROPIUS_ACTIVE_LOGIN_EXPIRATION_TIME_MS);
        this.expires = goal > max ? new Date(max) : new Date(goal);
    }

    assert() {
        if (!this.isValid) throw new Error(`Active login set invalid`);
        if (this.isExpired) throw new Error(`Active login is expired`);
    }

    @AfterLoad()
    reportUnreadableSecrets() {
        reportUnreadableSecrets("active login", this.id, this.data);
    }

    toJSON() {
        return {
            id: this.id,
            created: this.created,
            isValid: this.isValid,
            supportsSync: this.supportsSync,
        };
    }
}
