import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { logUnhandledRejections } from "./unhandled-rejection.js";

describe("logUnhandledRejections", () => {
    it("registers a listener that logs the rejection reason with its stack", () => {
        const source = new EventEmitter();
        const logged: { message: string; stack?: string }[] = [];
        logUnhandledRejections({ error: (message, stack) => logged.push({ message, stack }) }, source as any);
        assert.equal(source.listenerCount("unhandledRejection"), 1);

        const reason = new Error('Could not decrypt login data field "token"');
        source.emit("unhandledRejection", reason);
        source.emit("unhandledRejection", "plain reason");
        assert.equal(logged.length, 2);
        assert.match(logged[0].message, /Could not decrypt login data field "token"/);
        assert.equal(logged[0].stack, reason.stack);
        assert.match(logged[1].message, /plain reason/);
    });

    it("keeps a process alive for the TypeORM lazy-relation pattern, which kills it without the listener", () => {
        // like RelationLoader.setPromise: the caller awaits `loading`, `loading.then(...)` is left floating.
        // Run in a child process: the test runner itself fails tests on unhandled rejections.
        const moduleUrl = pathToFileURL(path.join(import.meta.dirname, "unhandled-rejection.js")).href;
        const script = (install: boolean) => `
            import { logUnhandledRejections } from ${JSON.stringify(moduleUrl)};
            if (${install}) logUnhandledRejections({ error: (m) => console.log("LOGGED " + m) });
            const loading = Promise.reject(new Error("lazy relation failed"));
            loading.then(() => undefined);
            try { await loading; } catch { console.log("CAUGHT"); }
            await new Promise((resolve) => setTimeout(resolve, 50));
            console.log("ALIVE");`;
        const run = (install: boolean) =>
            spawnSync(process.execPath, ["--input-type=module", "-e", script(install)], { encoding: "utf8" });

        const withListener = run(true);
        assert.equal(withListener.status, 0, withListener.stderr);
        assert.match(withListener.stdout, /CAUGHT/);
        assert.match(withListener.stdout, /LOGGED .*lazy relation failed/);
        assert.match(withListener.stdout, /ALIVE/);

        const without = run(false);
        assert.notEqual(without.status, 0);
        assert.doesNotMatch(without.stdout, /ALIVE/);
    });
});
