import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import chalk from "chalk";
import { applyProjectOverrides, updateUserSettings } from "./config.js";
import { visibleText } from "./permissions/index.js";
import { listProjectItems, projectFileId, readProjectFile } from "./project-items.js";
function readUserSettings(config) {
    const p = path.join(config.homeDir, "settings.json");
    try {
        if (!fs.existsSync(p))
            return {};
        return JSON.parse(fs.readFileSync(p, "utf8"));
    }
    catch {
        return {};
    }
}
function approvedItems(config) {
    const all = readUserSettings(config).projectTrust;
    const here = path.resolve(config.workdir);
    return all && Object.hasOwn(all, here) ? all[here] : undefined;
}
function trustedByPathOnly(config) {
    const list = readUserSettings(config).trustedProjects;
    const here = path.resolve(config.workdir);
    return Array.isArray(list) && list.some((p) => path.resolve(p) === here);
}
const isApproved = (item, approved) => !!approved && Object.hasOwn(approved, item.id) && approved[item.id] === item.hash;
/** Remember exactly these items for this project, replacing what was there. */
export function approveProject(config, items) {
    const here = path.resolve(config.workdir);
    updateUserSettings(config, (current) => {
        current.projectTrust = {
            ...current.projectTrust,
            [here]: Object.fromEntries(items.map((i) => [i.id, i.hash])),
        };
        dropPathTrust(current, here);
    });
}
export function forgetProject(config) {
    const here = path.resolve(config.workdir);
    updateUserSettings(config, (current) => {
        if (current.projectTrust)
            delete current.projectTrust[here];
        dropPathTrust(current, here);
    });
}
function dropPathTrust(current, here) {
    if (Array.isArray(current.trustedProjects)) {
        current.trustedProjects = current.trustedProjects.filter((p) => path.resolve(p) !== here);
    }
}
const MAX_SHOWN = 40;
const MAX_LABEL = 500;
/** One line per item. Control characters are shown, and anything cut is counted. */
export function describeItems(items) {
    const lines = items.slice(0, MAX_SHOWN).map((i) => {
        const text = visibleText(i.label).replace(/\n/g, "\\n");
        const cut = text.length - MAX_LABEL;
        return `${i.changed ? "[changed] " : ""}${cut > 0 ? `${text.slice(0, MAX_LABEL)}… (${cut} more characters)` : text}`;
    });
    if (items.length > MAX_SHOWN)
        lines.push(`… and ${items.length - MAX_SHOWN} more. See .claw/ before you answer.`);
    return lines;
}
export const defaultTrustPrompter = (req) => {
    return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        const why = req.alreadyApproved
            ? "This project changed since you approved it. It now also asks to:"
            : req.trustedByPathOnly
                ? "You trusted this folder before. claw now remembers what you approve, so please check it once. It asks to:"
                : "This project asks to:";
        process.stdout.write("\n" +
            chalk.yellow(`⚠  ${why}`) +
            "\n" +
            describeItems(req.items)
                .map((l) => chalk.yellow(`     - ${l}`) + "\n")
                .join("") +
            chalk.yellow("   Hooks and MCP servers run commands on your machine. Agents and skills instruct the model.") +
            "\n" +
            chalk.yellow(`   Allow this in ${visibleText(req.workdir)}? `) +
            chalk.dim("[y]es (remember until it changes) / [N]o / [o]nce: "));
        let answered = "no";
        rl.once("close", () => resolve(answered));
        rl.question("", (answer) => {
            const a = answer.trim().toLowerCase();
            if (a === "y" || a === "yes")
                answered = "yes";
            else if (a === "o" || a === "once")
                answered = "once";
            rl.close();
        });
    });
};
const ALLOW = { trustHooks: true, trustMcp: true, trustDefinitions: true };
const DENY = { trustHooks: false, trustMcp: false, trustDefinitions: false };
/** The project's settings, or an error message when the file can't be used. */
function readProjectSettings(workdir) {
    const file = path.join(workdir, ".claw", "settings.json");
    try {
        if (!fs.existsSync(file))
            return { settings: {} };
        return { settings: JSON.parse(fs.readFileSync(file, "utf8")) };
    }
    catch (e) {
        return { error: `${file} is not valid JSON (${e?.message ?? e})` };
    }
}
/**
 * Ask before honoring anything in the project that can run commands, instruct
 * the model, redirect the API key or loosen permissions. "yes" is remembered
 * for exactly what was shown; a later change asks again.
 *
 * Non-interactive callers (no TTY) get a hard deny with a stderr warning.
 */
export async function resolveProjectTrust(config, opts = { interactive: true }) {
    const read = readProjectSettings(config.workdir);
    if ("error" in read) {
        // Fail closed: a trust gate must not grant trust on its own error path.
        console.error(chalk.yellow(`[claw] ${read.error}; ignoring project-level settings.`));
        return DENY;
    }
    const items = listProjectItems(config.workdir, read.settings, config.withheldProjectSettings);
    const allow = () => {
        config.approvedProjectItems = Object.fromEntries(items.map((i) => [i.id, i.hash]));
        applyProjectOverrides(config);
        return ALLOW;
    };
    const approved = approvedItems(config);
    const open = items
        .filter((i) => !isApproved(i, approved))
        .map((i) => ({ ...i, changed: !!approved && Object.hasOwn(approved, i.id) }));
    if (open.length === 0)
        return allow();
    const req = {
        workdir: path.resolve(config.workdir),
        items: open,
        alreadyApproved: items.length - open.length,
        trustedByPathOnly: trustedByPathOnly(config),
    };
    if (!opts.interactive) {
        console.error(chalk.yellow(`[claw] ${visibleText(req.workdir)} has project settings you have not approved${approved || req.trustedByPathOnly ? " in their current form" : ""}; ignoring all of them (non-interactive run):\n` +
            describeItems(open).map((l) => `  - ${l}\n`).join("") +
            "  To approve them, review the list and run `claw trust` there."));
        return DENY;
    }
    const answer = await (opts.prompter ?? defaultTrustPrompter)(req);
    if (answer !== "no") {
        // What gets loaded next must be what was on screen.
        const now = readProjectSettings(config.workdir);
        const shown = Object.fromEntries(items.map((i) => [i.id, i.hash]));
        const same = !("error" in now) &&
            listProjectItems(config.workdir, now.settings, config.withheldProjectSettings).every((i) => isApproved(i, shown) || i.hash.startsWith("unverifiable:"));
        if (!same) {
            console.error(chalk.yellow("[claw] this project's settings changed while you were deciding; ignoring them. Start again to review them."));
            return DENY;
        }
    }
    if (answer === "yes")
        approveProject(config, items);
    if (answer !== "no")
        return allow();
    console.error(chalk.yellow("[claw] ignoring this project's hooks, MCP servers, agents, skills and settings for this session."));
    return DENY;
}
/**
 * A definition file's text, or null when it may not be used. The files are read
 * again during the session, so one that changed after approval (a `git pull`,
 * say) is left out until claw is restarted and asks.
 */
export function readApprovedFile(config, file) {
    if (config.trustProjectDefinitions !== true)
        return null;
    const read = readProjectFile(file);
    if (!read)
        return null;
    // Without a list, the caller vouched for the project itself.
    const known = config.approvedProjectItems;
    const item = { id: projectFileId(config.workdir, file), hash: read.hash, label: "" };
    return !known || isApproved(item, known) ? read.content.toString("utf8") : null;
}
/** The project's `notifications` settings, if they are still the approved ones. */
export function approvedNotifications(config) {
    if (config.trustProjectDefinitions !== true)
        return undefined;
    const read = readProjectSettings(config.workdir);
    if ("error" in read)
        return undefined;
    const { notifications } = read.settings;
    const known = config.approvedProjectItems;
    const ok = !known || listProjectItems(config.workdir, { notifications })
        .filter((i) => i.id.startsWith("notifications "))
        .every((i) => isApproved(i, known));
    return ok ? notifications : undefined;
}
/**
 * `claw pr` works in a fresh checkout of HEAD, which can differ from the
 * folder that was approved. True when it holds nothing beyond what was.
 */
export function sameProjectItems(config, otherWorkdir) {
    const read = readProjectSettings(otherWorkdir);
    if ("error" in read)
        return false;
    return listProjectItems(otherWorkdir, read.settings).every((i) => isApproved(i, config.approvedProjectItems));
}
/** `claw trust [--yes|--revoke]`: approve or forget the current project. */
export async function runTrustCommand(config, args, interactive) {
    if (args.some((a) => !["--yes", "--revoke"].includes(a))) {
        console.error("usage: claw trust [--yes | --revoke]");
        return 2;
    }
    if (args.includes("--revoke")) {
        forgetProject(config);
        console.log("This project is no longer trusted.");
        return 0;
    }
    let asked = false;
    const outcome = await resolveProjectTrust(config, {
        interactive: interactive || args.includes("--yes"),
        prompter: async (req) => {
            asked = true;
            if (!args.includes("--yes"))
                return defaultTrustPrompter(req);
            for (const line of describeItems(req.items))
                console.log(`  - ${line}`);
            return "yes";
        },
    });
    if (!outcome.trustHooks)
        return 1;
    console.log(asked ? "Approved." : "Nothing to approve.");
    return 0;
}
//# sourceMappingURL=trust.js.map