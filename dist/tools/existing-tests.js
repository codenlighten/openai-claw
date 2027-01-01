import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { commandEnv } from "../env.js";
const TEST_FILE = /(^|\/)(tests?|__tests__|specs?)\/|[._-](test|spec)\.\w+$|(^|\/)test_[^/]+\.py$/i;
/** Lines that say nothing about behavior: brackets, imports, comments. */
const INCIDENTAL = /^([^\p{L}\p{N}]*|(import|from|using|use|require|#include)\b.*|(\/\/|#|\*|\/\*).*)$/u;
function countLines(text) {
    const out = new Map();
    for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (!INCIDENTAL.test(line))
            out.set(line, (out.get(line) ?? 0) + 1);
    }
    return out;
}
/**
 * What to tell the model when it changes a test that was there before it came.
 * Bending a test to fit a wrong fix makes the suite pass and hides the mistake.
 * Only lines committed in git count, so tests written in this session stay free.
 */
export function existingTestNote(workdir, file, before, after) {
    if (before === after || !TEST_FILE.test(path.relative(workdir, file).split(path.sep).join("/")))
        return "";
    const was = countLines(before);
    const now = countLines(after);
    const gone = [...was].filter(([line, n]) => n > (now.get(line) ?? 0)).map(([line]) => line);
    if (gone.length === 0)
        return "";
    const r = spawnSync("git", ["-c", "core.fsmonitor=false", "cat-file", "blob", `HEAD:./${path.basename(file)}`], { cwd: path.dirname(file), encoding: "utf8", timeout: 5_000, maxBuffer: 1 << 26 });
    if (r.status !== 0)
        return "";
    const committed = countLines(r.stdout);
    // More copies than committed means one of this session's own went.
    const lost = gone.filter((line) => (committed.get(line) ?? 0) > (now.get(line) ?? 0));
    if (lost.length === 0)
        return "";
    return `\nNote: this changed or removed ${lost.length} line(s) of an existing test, such as: ${lost[0].slice(0, 160)}\nAn existing test says what the code is meant to do. Unless the user asked for that behavior to change, put it back and make the code pass it. If the change is right, tell the user about it.`;
}
/**
 * Only git commands that never look into the working files: comparing those can
 * run a program named in the repository's config, and the model can write that
 * config. Even `diff-files` does, for a file as new as the index.
 */
function git(cwd, ...args) {
    return new Promise((resolve, reject) => execFile("git", ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args], { cwd, encoding: "utf8", timeout: 5_000, maxBuffer: 1 << 26, env: { ...commandEnv(), GIT_NO_LAZY_FETCH: "1" } }, (e, stdout) => (e ? reject(e) : resolve(stdout))));
}
/** The id git gives this text. */
function blobId(data, idLength) {
    return createHash(idLength === 64 ? "sha256" : "sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
}
const MAX_TEST_BYTES = 2_000_000;
/** File times come from a coarse clock that can be slightly behind. */
const CLOCK_SLACK_MS = 50;
/** The user waits for the report at the end of a run. */
const MAX_REPORT_MS = 5_000;
function stat(file) {
    try {
        return fs.lstatSync(file);
    }
    catch {
        return undefined;
    }
}
function readTest(file) {
    const s = stat(file);
    try {
        return s?.isFile() && s.size <= MAX_TEST_BYTES ? fs.readFileSync(file, "utf8") : undefined;
    }
    catch {
        return undefined;
    }
}
/** Saves asking git about files that were only touched. */
function sameAsCommitted(file, id) {
    try {
        return !!stat(file)?.isFile() && blobId(fs.readFileSync(file), id.length) === id;
    }
    catch {
        return false;
    }
}
/** Lines of `before` that are missing from `after`, a repeated line as often as it is missing. */
function missing(before, after) {
    const now = countLines(after);
    const out = [];
    for (const [line, n] of countLines(before)) {
        for (let lost = n - (now.get(line) ?? 0); lost > 0; lost--)
            out.push(line);
    }
    return out;
}
/**
 * The tests as they were before a run, to tell the user which of them it
 * changed. The model was told to say so itself and mostly did not. Compares
 * files and not tool calls, so a shell command counts and a change that was
 * put back does not.
 */
export class TestSnapshot {
    workdir;
    startedAt;
    committed;
    own;
    unread;
    constructor(workdir, startedAt, 
    /** Tests git has, by path: the id of the committed text. */
    committed, 
    /** Tests that differed from the commit already: their text. */
    own, 
    /** Tests whose text was not kept: too large, or unreadable. */
    unread) {
        this.workdir = workdir;
        this.startedAt = startedAt;
        this.committed = committed;
        this.own = own;
        this.unread = unread;
    }
    /** Undefined outside a git repository. */
    static async take(workdir) {
        const startedAt = Date.now() - CLOCK_SLACK_MS;
        try {
            const [tree, list] = await Promise.all([
                git(workdir, "ls-tree", "-r", "-z", "HEAD"),
                git(workdir, "ls-files", "--cached", "--others", "--exclude-standard", "-z"),
            ]);
            const ids = new Map();
            for (const entry of tree.split("\0")) {
                const m = /^100\d+ blob (\S+)\t([^]+)$/.exec(entry);
                if (m)
                    ids.set(m[2], m[1]);
            }
            const committed = new Map();
            const own = new Map();
            const unread = new Set();
            const files = [...new Set(list.split("\0"))].filter((file) => TEST_FILE.test(file));
            const look = async (file) => {
                const full = path.join(workdir, file);
                const s = stat(full);
                if (!s?.isFile())
                    return;
                const data = s.size <= MAX_TEST_BYTES ? await fs.promises.readFile(full).catch(() => undefined) : undefined;
                if (!data)
                    return void unread.add(file);
                const id = ids.get(file);
                if (id && blobId(data, id.length) === id)
                    committed.set(file, id);
                else
                    own.set(file, data.toString("utf8"));
            };
            for (let i = 0; i < files.length; i += 64)
                await Promise.all(files.slice(i, i + 64).map(look));
            return new TestSnapshot(workdir, startedAt, committed, own, unread);
        }
        catch {
            return undefined;
        }
    }
    /** The tests that no longer say what they said. */
    async compare() {
        const touched = (file) => {
            const s = stat(path.join(this.workdir, file));
            return !s || s.ctimeMs >= this.startedAt;
        };
        const files = [...this.committed.keys(), ...this.own.keys()].filter(touched);
        const changed = [];
        let added;
        const deadline = Date.now() + MAX_REPORT_MS;
        let unchecked = [...this.unread].filter(touched).length;
        for (const file of files.sort()) {
            if (Date.now() > deadline) {
                unchecked++;
                continue;
            }
            const id = this.committed.get(file);
            if (id && sameAsCommitted(path.join(this.workdir, file), id))
                continue;
            let before;
            try {
                before = this.own.get(file) ?? (await git(this.workdir, "cat-file", "blob", id));
            }
            catch {
                unchecked++;
                continue;
            }
            const all = missing(before, "");
            if (all.length === 0)
                continue;
            const full = path.join(this.workdir, file);
            let after = readTest(full);
            if (after === undefined) {
                if (stat(full)) {
                    changed.push({ file, state: "replaced", lost: all });
                    continue;
                }
                // Moved, perhaps with changes? Then the file most like it is the one to compare.
                added ??= await this.addedTests();
                let best = all.length / 2;
                for (const text of added.values()) {
                    const n = missing(before, text).length;
                    if (n < best)
                        [best, after] = [n, text];
                }
                if (after === undefined) {
                    changed.push({ file, state: "deleted", lost: all });
                    continue;
                }
            }
            const lost = missing(before, after);
            if (lost.length > 0)
                changed.push({ file, state: "changed", lost });
        }
        return { changed, unchecked };
    }
    /** What to tell the user, or undefined when every test still says what it said. */
    async report() {
        const { changed, unchecked } = await this.compare();
        const rest = unchecked ? `\n  - touched, but could not be compared: ${unchecked} file(s)` : "";
        if (changed.length === 0)
            return rest ? `Could not check whether this run changed existing tests:${rest}` : undefined;
        const describe = ({ file, state, lost }) => {
            if (state === "deleted")
                return `${file} (deleted)`;
            if (state === "replaced")
                return `${file} (replaced by something that cannot be compared)`;
            return `${file} (${lost.length} line${lost.length > 1 ? "s" : ""}, such as: \`${lost[0].slice(0, 120).replace(/`/g, "'")}\`)`;
        };
        const shown = changed.slice(0, 5).map((c) => `\n  - ${describe(c).replace(/\p{Cc}/gu, " ")}`);
        const more = changed.length > 5 ? `\n  - and ${changed.length - 5} more` : "";
        return `Tests that were there before this run were changed or removed. Check that this is what you wanted:${shown.join("")}${more}${rest}`;
    }
    /**
     * What to ask the model before it finishes, or undefined. It mostly changes a
     * test along with the code, before any run, so it never learns that the
     * original fails. Notes at the time of the edit did not help.
     */
    async question() {
        const { changed } = await this.compare();
        if (changed.length === 0)
            return undefined;
        const files = changed.slice(0, 5).map(({ file, state, lost }) => {
            const lines = lost.slice(0, 12).map((l) => `    ${l.slice(0, 300)}`);
            if (lost.length > 12)
                lines.push(`    (and ${lost.length - 12} more)`);
            return `${file}${state === "changed" ? "" : ` (${state})`}, original lines that are gone:\n${lines.join("\n")}`;
        });
        if (changed.length > 5)
            files.push(`and ${changed.length - 5} more file(s)`);
        return `[Automatic check by claw, not written by the user] Before you finish: you changed or removed tests that were there before you started.

${files.join("\n\n")}

Decide for each one:
- The user asked for exactly this behavior to change, or the change does not alter what is tested (a rename, a move): keep it.
- Otherwise put the original lines back, keep the tests you added, and run them. If an original test fails, your code broke something that worked: fix the code, not the test.

Then give your final answer to the user again in full. It must name every behavior that an existing test described and that is different now, if any.`;
    }
    async addedTests() {
        const out = new Map();
        const list = await git(this.workdir, "ls-files", "--cached", "--others", "--exclude-standard", "-z").catch(() => "");
        for (const file of new Set(list.split("\0"))) {
            if (!TEST_FILE.test(file) || this.committed.has(file) || this.own.has(file))
                continue;
            const text = readTest(path.join(this.workdir, file));
            if (text !== undefined)
                out.set(file, text);
        }
        return out;
    }
}
//# sourceMappingURL=existing-tests.js.map