import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { vscodeReturnAddress } from "./vscodeReturn.ts";

const WEB_QUERY = "vscode-reqid=1&vscode-scheme=vscode&vscode-authority=ccims.gropius-vsc&vscode-path=%252Fsigned-in";

function stateFor(target: unknown): string {
    return Buffer.from(JSON.stringify({ nonce: "n", target })).toString("base64url");
}

function returnTo(target: unknown): string | undefined {
    return vscodeReturnAddress({ code: "the-code", state: stateFor(target) });
}

describe("vscodeReturnAddress", () => {
    for (const target of [
        "vscode://ccims.gropius-vsc/signed-in",
        "vscode://ccims.gropius-vsc/signed-in?windowId=3",
        "vscodium-insiders://ccims.gropius-vsc/signed-in",
        "cursor://ccims.gropius-vsc/signed-in",
        `http://localhost:9999/callback?${WEB_QUERY}`,
        `http://127.0.0.1:9999/stable-5333c1/callback?${WEB_QUERY}`,
        `https://[::1]/callback?${WEB_QUERY}`,
        `HTTP://LOCALHOST:9999/callback?${WEB_QUERY}`
    ]) {
        it(`returns to ${target}`, () => {
            const address = new URL(returnTo(target)!);
            const expected = new URL(target);
            assert.equal(
                address.protocol + address.host + address.pathname,
                expected.protocol + expected.host + expected.pathname
            );
            for (const [name, value] of expected.searchParams) {
                assert.equal(address.searchParams.get(name), value);
            }
            assert.equal(address.searchParams.get("code"), "the-code");
            assert.equal(address.searchParams.get("state"), stateFor(target));
        });
    }

    for (const target of [
        "javascript:alert(1)",
        "JavaScript://ccims.gropius-vsc/%0aalert(1)",
        "data:text/html,<script>alert(1)</script>",
        "file://ccims.gropius-vsc/",
        "vscode://vscode.github-authentication/did-authenticate",
        "vscode://ccims.gropius-vsc.evil.org/",
        "vscode://ccims.gropius-vsc./signed-in",
        "vscode://CCIMS.GROPIUS-VSC/signed-in",
        "vscode://ccims.gropius-vsc:80/signed-in",
        "vscode://ccims.gropius-vsc@evil.org/signed-in",
        "vscode://user@ccims.gropius-vsc/signed-in",
        "vscode:ccims.gropius-vsc/signed-in",
        "vscode:///ccims.gropius-vsc/signed-in",
        "vscode-remote://ccims.gropius-vsc/signed-in",
        `https://code.example.org/callback?${WEB_QUERY}`,
        `http://localhost@evil.org/callback?${WEB_QUERY}`,
        `http://localhost:1@evil.org/callback?${WEB_QUERY}`,
        `http://evil@localhost/callback?${WEB_QUERY}`,
        `http://localhost.evil.org/callback?${WEB_QUERY}`,
        `http://localhost./callback?${WEB_QUERY}`,
        `http://localhost%2eevil.org/callback?${WEB_QUERY}`,
        `http://evil.org#@localhost/callback?${WEB_QUERY}`,
        `http://evil.org\\@localhost/callback?${WEB_QUERY}`,
        `http://127.0.0.1.evil.org/callback?${WEB_QUERY}`,
        `http://0.0.0.0/callback?${WEB_QUERY}`,
        `//localhost/callback?${WEB_QUERY}`,
        "http://localhost:3000/open?url=https://evil.org",
        "http://localhost:3000/callback?vscode-authority=evil.extension&vscode-authority=ccims.gropius-vsc",
        "",
        42,
        undefined
    ]) {
        it(`refuses ${target}`, () => assert.equal(returnTo(target), undefined));
    }

    it("refuses a state it cannot read", () => {
        for (const state of [undefined, "", "###", "bnVsbA", ["a"], Buffer.from("{}").toString("base64url")]) {
            assert.equal(vscodeReturnAddress({ code: "c", state }), undefined);
        }
    });

    it("passes an error on, and replaces what the target already contains", () => {
        const target = "vscode://ccims.gropius-vsc/signed-in?code=old&error=old";
        const state = stateFor(target);
        const address = new URL(vscodeReturnAddress({ state, error: "access_denied", error_description: "No & no" })!);
        assert.deepEqual(Object.fromEntries(address.searchParams), {
            state,
            error: "access_denied",
            error_description: "No & no"
        });
    });
});
