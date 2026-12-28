import { Column, Entity, Index, ManyToOne, PrimaryGeneratedColumn } from "typeorm";
import type { TokenScope } from "../../backend-services/token.service.js";
import { ActiveLogin } from "./ActiveLogin.entity.js";

export enum DeviceAuthorizationState {
    /** The user did not decide yet */
    PENDING = "PENDING",
    APPROVED = "APPROVED",
    DENIED = "DENIED",
}

/**
 * An attempt to sign in with a code the user enters in the browser (RFC 8628).
 * It is deleted when its tokens are issued, or some time after it expired.
 */
@Entity()
export class DeviceAuthorization {
    @PrimaryGeneratedColumn("uuid")
    id: string;

    /** The device code itself is only known to the client */
    @Index({ unique: true })
    @Column()
    deviceCodeHash: string;

    /** What the user enters, without the dash */
    @Index({ unique: true })
    @Column()
    userCode: string;

    /** Not a relation, because built-in clients are not in the database */
    @Column()
    clientId: string;

    @Column("json")
    scope: TokenScope[];

    @Column()
    expires: Date;

    /** Seconds the client has to wait between two requests */
    @Column()
    interval: number;

    @Column({ nullable: true })
    lastPolled: Date;

    @Column({ default: DeviceAuthorizationState.PENDING })
    state: string;

    /** When the user approved or denied */
    @Column({ nullable: true })
    decided: Date;

    /** The login of the user who approved */
    @ManyToOne(() => ActiveLogin, { eager: true, nullable: true, onDelete: "CASCADE" })
    activeLogin: ActiveLogin | null;
}
