import { spawnSync } from "node:child_process";
import path from "node:path";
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
//# sourceMappingURL=existing-tests.js.map