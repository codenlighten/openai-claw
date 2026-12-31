import { createHash } from "node:crypto";
import readline from "node:readline";
import chalk from "chalk";
import { updateUserSettings } from "../config.js";
import { analyzeShell } from "./shell.js";
export class PermissionManager {
    config;
    sessionAllows = [];
    prompter;
    constructor(config, prompter) {
        this.config = config;
        this.prompter = prompter ?? defaultReadlinePrompter();
    }
    setPrompter(p) {
        this.prompter = p;
    }
    setMode(mode) {
        this.config.permissionMode = mode;
    }
    get mode() {
        return this.config.permissionMode;
    }
    async check(toolName, input, meta) {
        if (this.config.permissionMode === "bypassPermissions")
            return { allow: true };
        const { key, segmentKeys, opaque } = describeKeys(toolName, input);
        // Deny wins, and it is tested against EVERY command in a chain — otherwise
        // `deniedTools: ["Bash(rm:*)"]` would sit out `git status && rm -rf ~`.
        for (const candidate of [key, ...segmentKeys]) {
            if (matchesAny(candidate, this.config.deniedTools)) {
                return { allow: false, reason: `denied by config (${candidate})` };
            }
        }
        // With per-command deny rules in force, a command line that could not be
        // read in full may hide a denied one. A blanket "Bash" allow is not enough
        // then; only approval of this exact command is.
        const exactOnly = opaque === true && this.config.deniedTools.some((d) => d.startsWith("Bash("));
        const allows = [...this.config.allowedTools, ...this.sessionAllows.map((a) => a.pattern)];
        if (exactOnly ? allows.includes(key) : matchesAny(key, allows))
            return { allow: true };
        if (this.config.permissionMode === "acceptEdits") {
            if (toolName === "Write" || toolName === "Edit")
                return { allow: true };
        }
        if (this.config.permissionMode === "plan") {
            // Plan mode forbids changing things, not looking at them. WebFetch and
            // WebSearch carry needsPermission, so a blanket deny blocked the research
            // the plan-mode prompt explicitly tells the model to do.
            if (meta?.mutates === false)
                return { allow: true };
            return { allow: false, reason: "plan mode — propose changes instead of executing them" };
        }
        const answer = await this.prompter({ tool: toolName, key, input });
        if (answer === "yes")
            return { allow: true };
        if (answer === "always") {
            // Scope "always" to the described key (e.g. Bash(npm:*)), not the bare
            // tool name — otherwise approving one Bash command would whitelist
            // every future Bash invocation in the session.
            this.sessionAllows.push({ pattern: key });
            return { allow: true };
        }
        if (answer === "save") {
            this.config.allowedTools.push(key);
            // Add to the user's own list. Writing config.allowedTools back would make
            // a trusted project's rules apply to every other project.
            updateUserSettings(this.config, (current) => {
                const own = Array.isArray(current.allowedTools) ? current.allowedTools : [];
                if (!own.includes(key))
                    current.allowedTools = [...own, key];
            });
            return { allow: true };
        }
        return { allow: false, reason: "user denied" };
    }
}
/** Build the strings that permission rules are matched against. */
export function describeKeys(tool, input) {
    if (tool === "Bash" && input && typeof input.command === "string") {
        return describeBash(input.command);
    }
    if (tool === "WebFetch" && input && typeof input.url === "string") {
        // Scope to the host. A bare "WebFetch" key meant one "always" answer
        // approved every later URL, including cloud metadata and localhost.
        let host;
        try {
            host = new URL(input.url).host || "(no host)";
        }
        catch {
            host = "(invalid url)";
        }
        return { key: `WebFetch(${host})`, segmentKeys: [] };
    }
    return { key: tool, segmentKeys: [] };
}
const MAX_CHAIN_KEY_LEN = 200;
/**
 * A rule like `Bash(git:*)` is a reusable grant, so it is minted only for a
 * command line that was read in full and runs one plainly-named program. The
 * name is kept as written: approving `git` does not approve `./git`.
 *
 * Everything else gets a `Bash(chain:…)` key that matches only the identical
 * command. If the readable form is shortened or normalized, a hash of the
 * original is appended so that two different commands never share a key.
 */
function describeBash(command) {
    const { reusableWord, commands, opaque } = analyzeShell(command);
    const segmentKeys = commands.map((c) => `Bash(${c}:*)`);
    if (reusableWord !== null)
        return { key: `Bash(${reusableWord}:*)`, segmentKeys, opaque };
    const readable = command.replace(/\s+/g, " ").trim().slice(0, MAX_CHAIN_KEY_LEN);
    const suffix = readable === command ? "" : ` #sha256:${createHash("sha256").update(command, "utf8").digest("hex")}`;
    return { key: `Bash(chain:${readable}${suffix})`, segmentKeys, opaque };
}
// Permission rule syntax accepted by matchesAny:
//   "Read"            — exact tool name (matches the bare key "Read")
//   "Bash"            — any Bash invocation (matches "Bash(<anything>)")
//   "Bash:*"          — same as above (prefix wildcard)
//   "Bash(npm:*)"     — a single plain `npm …` command (exact described key)
//   "Bash(chain:…)"   — that one exact command line
function matchesAny(key, patterns) {
    for (const pat of patterns) {
        if (pat === key)
            return true;
        if (pat.endsWith(":*")) {
            const prefix = pat.slice(0, -2);
            if (key.startsWith(prefix))
                return true;
        }
        if (!pat.includes("(") && key.startsWith(pat + "("))
            return true;
    }
    return false;
}
function defaultReadlinePrompter() {
    let rl = null;
    const get = () => {
        if (!rl)
            rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        return rl;
    };
    return ({ tool, key, input }) => new Promise((resolve) => {
        const r = get();
        // stdin ending means nobody can answer. Without this the promise never
        // settles and the run just stops.
        const onClose = () => resolve("no");
        r.once("close", onClose);
        const command = input?.command;
        if (tool === "Bash" && typeof command === "string") {
            // The key is a summary; show what will actually run.
            process.stdout.write("\n" + visibleText(command));
        }
        process.stdout.write(chalk.yellow(`\n? Allow ${chalk.bold(tool)} (${key})? `) +
            chalk.dim("[y]es / [n]o / [a]lways / [s]ave: "));
        r.question("", (answer) => {
            r.off("close", onClose);
            const a = answer.trim().toLowerCase();
            if (a === "y" || a === "yes")
                return resolve("yes");
            if (a === "a" || a === "always")
                return resolve("always");
            if (a === "s" || a === "save")
                return resolve("save");
            resolve("no");
        });
    });
}
/**
 * Text for an approval prompt. Control and bidirectional-override characters
 * can make a terminal show something other than what will run, so print them
 * as escapes. Newlines and tabs stay.
 */
export function visibleText(s) {
    return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}
//# sourceMappingURL=index.js.map