import type { MigrationInterface, QueryRunner } from "typeorm";

/** Sign-ins with a code (device authorization grant) that wait for the user */
export class Migration1798449130766 implements MigrationInterface {
    name = "Migration1798449130766";

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(
            `CREATE TABLE "device_authorization" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "deviceCodeHash" character varying NOT NULL, "userCode" character varying NOT NULL, "clientId" character varying NOT NULL, "scope" json NOT NULL, "expires" TIMESTAMP NOT NULL, "interval" integer NOT NULL, "lastPolled" TIMESTAMP, "state" character varying NOT NULL DEFAULT 'PENDING', "decided" TIMESTAMP, "activeLoginId" uuid, CONSTRAINT "PK_e360bd227c20f47c8c1c7ccbaec" PRIMARY KEY ("id"))`,
        );
        await queryRunner.query(
            `CREATE UNIQUE INDEX "IDX_35098f776077e429415c0a7a9a" ON "device_authorization" ("deviceCodeHash")`,
        );
        await queryRunner.query(
            `CREATE UNIQUE INDEX "IDX_b35d7ecbf80b872f4427f9bfcc" ON "device_authorization" ("userCode")`,
        );
        await queryRunner.query(
            `ALTER TABLE "device_authorization" ADD CONSTRAINT "FK_acc2a41f08e6248de8c929cf4f3" FOREIGN KEY ("activeLoginId") REFERENCES "active_login"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
        );
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP TABLE "device_authorization"`);
    }
}
