import { Injectable } from "@nestjs/common";
import { randomBytes, randomInt } from "crypto";
import { DataSource, LessThan, MoreThan, Repository } from "typeorm";
import type { TokenScope } from "../../backend-services/token.service.js";
import { hash } from "../../util/utils.js";
import { DeviceAuthorization, DeviceAuthorizationState } from "../postgres/DeviceAuthorization.entity.js";

export const DEVICE_CODE_LIFETIME_MS = 10 * 60 * 1000;
/** Expired entries are kept for a while, so that a client that still polls gets to know why it fails */
const KEEP_EXPIRED_MS = 60 * 60 * 1000;
const POLL_INTERVAL_S = 5;
/** Networks do not deliver requests in exact intervals */
const POLL_TOLERANCE_MS = 500;

/** Letters that are not mixed up and do not form words, see RFC 8628 section 6.1 */
const USER_CODE_LETTERS = "BCDFGHJKLMNPQRSTVWXZ";
const USER_CODE_LENGTH = 8;

/** @returns the code as it is stored, whatever case and separators the user typed */
export function normalizeUserCode(input: string): string {
    return input.toUpperCase().replace(/[^A-Z]/g, "");
}

export function formatUserCode(code: string): string {
    return `${code.slice(0, USER_CODE_LENGTH / 2)}-${code.slice(USER_CODE_LENGTH / 2)}`;
}

@Injectable()
export class DeviceAuthorizationService extends Repository<DeviceAuthorization> {
    constructor(dataSource: DataSource) {
        super(DeviceAuthorization, dataSource.createEntityManager());
    }

    /** @returns the entry and the device code, which is not stored */
    async start(clientId: string, scope: TokenScope[]): Promise<{ entry: DeviceAuthorization; deviceCode: string }> {
        await this.delete({ expires: LessThan(new Date(Date.now() - KEEP_EXPIRED_MS)) });
        const deviceCode = randomBytes(32).toString("base64url");
        const letters = Array.from(
            { length: USER_CODE_LENGTH },
            () => USER_CODE_LETTERS[randomInt(USER_CODE_LETTERS.length)],
        );
        const entry = await this.save(
            this.create({
                deviceCodeHash: hash(deviceCode),
                userCode: letters.join(""),
                clientId,
                scope,
                expires: new Date(Date.now() + DEVICE_CODE_LIFETIME_MS),
                interval: POLL_INTERVAL_S,
            }),
        );
        return { entry, deviceCode };
    }

    /** @returns the entry the user can still decide about */
    async findPending(userCode: string): Promise<DeviceAuthorization | null> {
        return this.findOneBy(this.pending(userCode));
    }

    /**
     * Stores the decision of the user. Only the first one counts, also if several arrive at the same time.
     *
     * @param activeLoginId the login of the user who approved, undefined to deny
     * @returns whether there was something to decide
     */
    async decide(userCode: string, activeLoginId: string | undefined): Promise<boolean> {
        const result = await this.update(this.pending(userCode), {
            state: activeLoginId ? DeviceAuthorizationState.APPROVED : DeviceAuthorizationState.DENIED,
            decided: new Date(),
            activeLogin: activeLoginId ? { id: activeLoginId } : null,
        });
        return result.affected === 1;
    }

    /**
     * Notes that the client asked for its tokens
     *
     * @returns false if it asked too soon, it has to wait longer from now on then
     */
    async poll(entry: DeviceAuthorization): Promise<boolean> {
        const now = new Date();
        const elapsed = entry.lastPolled ? now.getTime() - entry.lastPolled.getTime() : Infinity;
        const isInTime = elapsed >= entry.interval * 1000 - POLL_TOLERANCE_MS;
        await this.update(entry.id, {
            lastPolled: now,
            interval: isInTime ? entry.interval : entry.interval + 5,
        });
        return isInTime;
    }

    private pending(userCode: string) {
        return {
            userCode: normalizeUserCode(userCode),
            state: DeviceAuthorizationState.PENDING,
            expires: MoreThan(new Date()),
        };
    }
}
