import fs from "node:fs";
import path from "node:path";
import { isInside } from "./access.js";
// A hook such as `bash scripts/check.sh` is only as trustworthy as the script.
// These functions find the project files a command line names, so that trust
// can cover them. They read a command, they do not run it: a name put together
// at run time, a wildcard or a module an interpreter imports is not found. In
// doubt a file is included, so one that is only mentioned counts too.
const MAX_FOUND = 200;
const MAX_SCRIPT_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
/** File lookups for a whole project. A hostile script must not stall the trust question. */
const MAX_LOOKUPS = 20_000;
const MAX_DIRS = 20;
/** Written or read by commands all the time, and not run by them. */
const DATA = /\.(log|txt|md|json|jsonl|csv|tsv|lock|xml|html|css|svg|png|jpe?g|gif|pdf|out|tmp|pid)$/i;
const SHELL = /\.(sh|bash|zsh|ksh)$/i;
const RECIPES = /^(GNUmakefile|makefile|\.?justfile)$/i;
const SHELL_SHEBANG = /^#!.*\b(ba|z|k|da)?sh\b/;
/** Programs whose argument is a script, whatever its name ends in. */
const INTERPRETER = /^(ba|z|k|da)?sh$|^(source|\.|node|deno|bun|tsx|ts-node|python[\d.]*|ruby|perl|php|lua|pwsh|exec|env)$/;
/** npm runs these by itself on install, pack or publish. */
const LIFECYCLE = /^(pre|post)?(install|prepare|publish|pack|version)$|^prepublishOnly$/;
/** `argv` for a program started without a shell; a string is a shell command line. */
export function filesOfCommand(workdir, command, cwd = workdir, budget = { lookups: 0 }) {
    const found = { files: [], scripts: new Map(), complete: true };
    const root = path.resolve(workdir);
    const seen = new Set();
    const isFile = (p) => {
        if (++budget.lookups > MAX_LOOKUPS) {
            found.complete = false;
            return false;
        }
        return statFile(p) !== null;
    };
    /** `dirs` are the folders the file may be run from. */
    const add = (file, dirs) => {
        if (seen.has(file))
            return;
        if (seen.size >= MAX_FOUND) {
            found.complete = false;
            return;
        }
        seen.add(file);
        found.files.push(file);
        if (SHELL.test(file) && (statFile(file) ?? 0) > MAX_SCRIPT_BYTES)
            found.complete = false;
        const text = shellText(file);
        // Scripts name their helpers from the project folder or from their own.
        if (text !== null)
            scan(wordsOf(text), [...new Set([root, path.dirname(file), ...dirs])], false);
    };
    const scan = (words, bases, direct) => {
        // Folders the command moves to, or tells a program to work in.
        const into = words.filter((w, i) => w && ["cd", "pushd", "-C", "--prefix", "--cwd", "--dir"].includes(words[i - 1]));
        const dirs = [...new Set([...bases, ...into.flatMap((w) => bases.flatMap((b) => [path.resolve(b, `./${w}`), path.resolve(b, w)]))])];
        if (dirs.length > MAX_DIRS) {
            dirs.length = MAX_DIRS;
            found.complete = false;
        }
        const runs = new Set(words.filter((_, i) => INTERPRETER.test(path.basename(beforeFlags(words, i)))));
        for (const w of new Set(words)) {
            if (budget.lookups > MAX_LOOKUPS)
                return;
            // Inside a script a bare word is rarely a file; in the command itself it can be.
            if (!w || (!direct && !/[./]/.test(w)) || (DATA.test(w) && !runs.has(w)))
                continue;
            for (const file of locate(w, dirs, root, isFile))
                add(file, dirs);
        }
        followRunners(words, dirs);
    };
    /** `npm run lint` and `make lint` name no file, but run what the project wrote in one. */
    const followRunners = (words, dirs) => {
        const programs = new Set(words.map((w) => path.basename(w)));
        if (["make", "gmake"].some((p) => programs.has(p))) {
            for (const n of ["GNUmakefile", "makefile", "Makefile"])
                for (const d of dirs)
                    if (isFile(path.join(d, n)))
                        add(path.join(d, n), [d]);
        }
        if (programs.has("just"))
            for (const n of ["justfile", "Justfile", ".justfile"])
                for (const d of dirs)
                    if (isFile(path.join(d, n)))
                        add(path.join(d, n), [d]);
        if (!["npm", "pnpm", "yarn", "bun"].some((p) => programs.has(p)))
            return;
        for (const d of new Set(dirs)) {
            if (!isInside(root, d))
                continue;
            const manifest = path.join(d, "package.json");
            if (!isFile(manifest))
                continue;
            const scripts = packageScripts(manifest);
            if (!scripts) {
                found.complete = false;
                continue;
            }
            const where = path.relative(root, d);
            const names = Object.keys(scripts);
            const given = new Set(words);
            let named = names.filter((n) => given.has(n.replace(/^(pre|post)/, "")) || given.has(n));
            // `npm run $TASK` hides the name, so it could be any of them.
            if (!named.length && (given.has("run") || given.has("run-script")))
                named = names;
            if (["i", "ci", "install", "add", "update", "rebuild", "pack", "publish", "version"].some((w) => given.has(w))) {
                named = names.filter((n) => named.includes(n) || LIFECYCLE.test(n));
            }
            for (const n of named) {
                const key = where ? `${where}: ${n}` : n;
                if (found.scripts.has(key))
                    continue;
                if (found.scripts.size >= MAX_FOUND) {
                    found.complete = false;
                    return;
                }
                found.scripts.set(key, scripts[n]);
                scan(wordsOf(scripts[n]), [d], true);
            }
        }
    };
    // An argument is a file name as it stands, and may also hold a command (`sh -c`).
    scan(typeof command === "string" ? wordsOf(command) : command.flatMap((a) => (/[\s=]/.test(a) ? [a, ...wordsOf(a)] : [a])), [cwd], true);
    return found;
}
function wordsOf(line) {
    const bare = line
        .replace(/\\\r?\n/g, " ")
        // Output files change on every run, and nothing runs them.
        .replace(/\d?>{1,2}\s*("[^"]*"|'[^']*'|[^\s;|&()<>]+)/g, " ")
        // "$ROOT/scripts/x.sh" becomes "/scripts/x.sh", which locate() also tries from here.
        .replace(/\$\{[^}]*\}|\$\w+/g, "");
    const quoted = [...bare.matchAll(/"([^"\n]+)"|'([^'\n]+)'/g)].map((m) => m[1] ?? m[2]);
    return [...bare.split(/[\s;|&()<>"'`=,{}[\]]+/), ...quoted.filter((q) => /\s/.test(q))].map((w) => w.replace(/\\(.)/g, "$1"));
}
/** Every file the word could mean: which folder a command runs in is not always clear. */
function locate(word, dirs, root, isFile) {
    const places = new Set(dirs.flatMap((d) => [path.resolve(d, word), path.resolve(d, `./${word}`)]));
    return [...places].filter((p) => p !== root && isInside(root, p) && isFile(p));
}
/** The word before this one, not counting flags: `bash` for the script in `bash -x script`. */
function beforeFlags(words, i) {
    let j = i - 1;
    while (j >= 0 && i - j < 10 && (words[j] === "" || words[j].startsWith("-")))
        j--;
    return words[j] ?? "";
}
/** The size of a regular file, or null. */
function statFile(p) {
    try {
        const s = fs.statSync(p);
        return s.isFile() ? s.size : null;
    }
    catch {
        return null;
    }
}
/** The commands in a shell script, makefile or justfile, or null for any other file. */
function shellText(file) {
    try {
        if ((statFile(file) ?? Infinity) > MAX_SCRIPT_BYTES)
            return null;
        const text = fs.readFileSync(file, "utf8");
        // Only the recipes run; the rest names what they build.
        if (RECIPES.test(path.basename(file)))
            return text.split("\n").filter((l) => /^\s/.test(l)).join("\n");
        if (!SHELL.test(file) && !SHELL_SHEBANG.test(text.slice(0, 200).split("\n")[0]))
            return null;
        return text.replace(/^\s*#.*$/gm, "");
    }
    catch {
        return null;
    }
}
function packageScripts(file) {
    try {
        if ((statFile(file) ?? Infinity) > MAX_MANIFEST_BYTES)
            return null;
        const { scripts } = JSON.parse(fs.readFileSync(file, "utf8"));
        return Object.fromEntries(Object.entries(scripts ?? {}).filter((e) => typeof e[1] === "string"));
    }
    catch {
        return null;
    }
}
//# sourceMappingURL=hook-files.js.map