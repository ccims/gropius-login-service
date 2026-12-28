/**
 * Where the page `/vscode` sends the browser after the login for the client `gropius-vscode`.
 *
 * The whole link to the login, and with it the state and the PKCE challenge, can come from an attacker. So a code only
 * goes to an editor on the computer of the user, where the extension ignores what it did not ask for. Any other address
 * could belong to the attacker.
 */

/** Editors based on VS Code register these schemes in the operating system */
const EDITOR_SCHEMES = [
    "vscode:",
    "vscode-insiders:",
    "vscodium:",
    "vscodium-insiders:",
    "code-oss:",
    "cursor:",
    "windsurf:"
];
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const EXTENSION_ID = "ccims.gropius-vsc";

export interface LoginAnswer {
    code?: unknown;
    state?: unknown;
    error?: unknown;
    error_description?: unknown;
}

/** @returns the address with the answer of the login service, undefined if it must not get it */
export function vscodeReturnAddress({ code, state, error, error_description }: LoginAnswer): string | undefined {
    const target = typeof state === "string" ? readTarget(state) : undefined;
    if (!target || !isEditorOfUser(target)) {
        return undefined;
    }
    const answer = { code, state, error, error_description };
    for (const [name, value] of Object.entries(answer)) {
        target.searchParams.delete(name);
        if (typeof value === "string") {
            target.searchParams.set(name, value);
        }
    }
    return target.href;
}

/** The state is base64url encoded JSON with the callback address of VS Code */
function readTarget(state: string): URL | undefined {
    try {
        const { target } = JSON.parse(atob(state.replace(/-/g, "+").replace(/_/g, "/")));
        return typeof target === "string" ? new URL(target) : undefined;
    } catch {
        return undefined;
    }
}

function isEditorOfUser(target: URL): boolean {
    if (target.username || target.password) {
        return false;
    }
    if (EDITOR_SCHEMES.includes(target.protocol)) {
        return target.host === EXTENSION_ID;
    }
    // VS Code in the browser passes the answer on to the extension named in the address
    return (
        ["http:", "https:"].includes(target.protocol) &&
        LOCAL_HOSTS.includes(target.hostname) &&
        target.searchParams.get("vscode-authority") === EXTENSION_ID
    );
}
