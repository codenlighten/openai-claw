import { spawn } from "node:child_process";
import { ok, err } from "./types.js";
import { shellCommand } from "../sandbox.js";
import { spawnBackgroundShell } from "./shell.js";
const DEFAULT_TIMEOUT = 120_000;
const MAX_TIMEOUT = 600_000;
const MAX_OUTPUT = 100_000;
export const bashTool = {
    name: "Bash",
    description: "Execute a bash command. Working directory persists, shell state does not. Always quote paths with spaces. Output is truncated at 100k chars. Timeout defaults to 120s (max 600s). Set run_in_background=true to start a long-running shell and get back a shell_id; poll it with BashOutput and stop it with KillShell.",
    needsPermission: true,
    mutates: true,
    parameters: {
        type: "object",
        properties: {
            command: { type: "string", description: "The bash command to execute" },
            description: { type: "string", description: "Brief description of what the command does" },
            timeout: { type: "number", description: "Timeout in ms (max 600000)" },
            run_in_background: { type: "boolean", description: "Run as a background shell; returns a shell_id for BashOutput/KillShell" },
        },
        required: ["command"],
    },
    async run(input, ctx) {
        let start;
        try {
            start = shellCommand(ctx.config, input.command, { withSecrets: input.with_secrets === true, background: input.run_in_background === true });
        }
        catch (e) {
            return err(`Command not run: ${e?.message ?? String(e)}`);
        }
        if (input.run_in_background) {
            const shell = spawnBackgroundShell(ctx.config, input.command, start);
            return ok(`Started background shell ${shell.id} (pid ${shell.pid}).\nUse BashOutput(shell_id="${shell.id}") to poll, KillShell to stop.`);
        }
        const timeout = Math.min(input.timeout ?? DEFAULT_TIMEOUT, MAX_TIMEOUT);
        const cwd = ctx.config.workdir;
        return new Promise((resolve) => {
            const child = spawn(start.file, start.args, {
                cwd,
                env: start.env,
                stdio: ["ignore", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            let timedOut = false;
            let killed = false;
            const timer = setTimeout(() => {
                timedOut = true;
                try {
                    child.kill("SIGTERM");
                    setTimeout(() => child.kill("SIGKILL"), 2000);
                }
                catch { }
            }, timeout);
            const abortHandler = () => {
                killed = true;
                try {
                    child.kill("SIGTERM");
                }
                catch { }
            };
            ctx.abortSignal?.addEventListener("abort", abortHandler);
            child.stdout.on("data", (d) => {
                const text = d.toString();
                stdout += text;
                if (stdout.length > MAX_OUTPUT)
                    stdout = stdout.slice(0, MAX_OUTPUT) + "\n[stdout truncated]";
                ctx.onProgress?.(text);
            });
            child.stderr.on("data", (d) => {
                const text = d.toString();
                stderr += text;
                if (stderr.length > MAX_OUTPUT)
                    stderr = stderr.slice(0, MAX_OUTPUT) + "\n[stderr truncated]";
                ctx.onProgress?.(text);
            });
            // A failed spawn (missing bash, deleted cwd) emits "error". With no
            // listener Node rethrows it as an uncaught exception and kills the CLI,
            // and this promise never settles.
            let settled = false;
            const finish = (result) => {
                if (settled)
                    return;
                settled = true;
                clearTimeout(timer);
                ctx.abortSignal?.removeEventListener("abort", abortHandler);
                resolve(result);
            };
            child.on("error", (e) => {
                finish(err(`Failed to start command: ${e?.message ?? String(e)}`));
            });
            child.on("close", (code) => {
                const parts = [];
                if (stdout)
                    parts.push(stdout);
                if (stderr)
                    parts.push(`[stderr]\n${stderr}`);
                if (timedOut)
                    parts.push(`[command timed out after ${timeout}ms]`);
                if (killed)
                    parts.push(`[command aborted]`);
                parts.push(`[exit code: ${code ?? -1}]`);
                const out = parts.join("\n");
                finish(code !== 0 || timedOut || killed ? err(out) : ok(out || "(no output)"));
            });
        });
    },
    preview: (input) => `Bash: ${input.command.split("\n")[0].slice(0, 100)}`,
};
/** With the sandbox on, the model needs to know what it cannot see and how to ask. */
export const sandboxedBashTool = {
    ...bashTool,
    description: `${bashTool.description} Commands run in a sandbox: credentials (.env files and private keys that git does not track, logins of gh, docker and cloud tools) and folders of other projects are hidden, and processes started with & end with the command. If a command fails because it needs one of these, run it again with with_secrets=true; the user is asked each time. Do not use it otherwise.`,
    parameters: {
        ...bashTool.parameters,
        properties: {
            ...bashTool.parameters.properties,
            with_secrets: { type: "boolean", description: "Run outside the sandbox, for a command that needs credentials. The user must approve it." },
        },
    },
};
//# sourceMappingURL=bash.js.map