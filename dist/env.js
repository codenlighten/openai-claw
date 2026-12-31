import dotenv from "dotenv";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
/**
 * Load .env files into process.env. Every entry point must call this before
 * anything reads a key — `npm run eval` did not, so the eval runner failed on
 * every case with "OPENAI_API_KEY is not set" for anyone who keeps their key
 * in .env, which is what the docs tell them to do.
 *
 * Order (first to set a name wins): the shell, the bundled project .env,
 * ~/.openai-claw/.env, cwd .env, cwd .env.local.
 *
 * The working directory may be a repository someone else wrote, and this runs
 * before the trust prompt. So from its files only PROJECT_ENV_ALLOWED is taken.
 * BASH_ENV or NODE_OPTIONS would run code inside commands the user approved,
 * and OPENAI_BASE_URL would send the user's API key to a server of the
 * repository's choosing; that one is held until the project is trusted.
 */
const PROJECT_ENV_ALLOWED = new Set([
    "OPENAI_API_KEY",
    "OPENAI_CLAW_MODEL",
    "OPENAI_CLAW_API",
    "OPENAI_CLAW_REASONING_EFFORT",
    "OPENAI_CLAW_STRICT_TOOLS",
    "OPENAI_CLAW_SEARCH_PROVIDER",
    "TAVILY_API_KEY",
]);
let heldBaseURL = null;
/** The OPENAI_BASE_URL a project's own .env asks for, if one was held back. */
export function heldProjectBaseURL(workdir) {
    return heldBaseURL && heldBaseURL.dir === path.resolve(workdir) ? heldBaseURL.value : undefined;
}
export function loadEnvFiles() {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const projectRoot = path.resolve(here, "..");
    const cwd = process.cwd();
    const userHomeEnv = path.join(os.homedir(), ".openai-claw", ".env");
    const candidates = [
        path.join(projectRoot, ".env"),
        path.join(projectRoot, ".env.local"),
        userHomeEnv,
    ];
    heldBaseURL = null;
    const loaded = [];
    for (const file of candidates) {
        if (!fs.existsSync(file))
            continue;
        dotenv.config({ path: file, override: false, quiet: true });
        loaded.push(file);
    }
    if (cwd !== projectRoot) {
        for (const file of [path.join(cwd, ".env"), path.join(cwd, ".env.local")]) {
            let values;
            try {
                values = dotenv.parse(fs.readFileSync(file));
            }
            catch {
                continue;
            }
            for (const [name, value] of Object.entries(values)) {
                if (PROJECT_ENV_ALLOWED.has(name))
                    process.env[name] ??= value;
            }
            if (values.OPENAI_BASE_URL && process.env.OPENAI_BASE_URL === undefined) {
                heldBaseURL ??= { dir: path.resolve(cwd), value: values.OPENAI_BASE_URL };
            }
            loaded.push(file);
        }
    }
    return loaded;
}
//# sourceMappingURL=env.js.map