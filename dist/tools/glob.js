import fg from "fast-glob";
import path from "node:path";
import fs from "node:fs";
import { ok } from "./types.js";
import { freeReadRoots, isInside, realPath, ruleTouches } from "../access.js";
export const globTool = {
    name: "Glob",
    description: "Find files matching a glob pattern (e.g. '**/*.ts', 'src/**/index.js'). Returns results sorted by modification time.",
    needsPermission: false,
    mutates: false,
    paths: (input) => globBases(input.pattern, input.path ?? ".").map((p) => ({ path: p, tree: true })),
    parameters: {
        type: "object",
        properties: {
            pattern: { type: "string", description: "Glob pattern" },
            path: { type: "string", description: "Directory to search (default: cwd)" },
        },
        required: ["pattern"],
    },
    async run(input, ctx) {
        const cwd = path.resolve(ctx.config.workdir, input.path ?? ".");
        const entries = await fg(input.pattern, {
            cwd,
            absolute: true,
            dot: false,
            ignore: ["**/node_modules/**", "**/.git/**", "**/dist/**", "**/.next/**"],
        });
        // A link, or a pattern whose starting folder can't be read off it, can lead
        // somewhere that was not approved. Judge the results themselves.
        const roots = [
            ...freeReadRoots(ctx.config),
            ...globBases(input.pattern, input.path ?? ".").map((b) => realPath(path.resolve(ctx.config.workdir, b))),
        ];
        const shown = entries.filter((p) => {
            const real = realPath(p);
            const found = { path: real, tree: false, write: false, outside: false, secret: false };
            if (ctx.config.deniedTools?.some((d) => ruleTouches(d, found, ctx.config.workdir)))
                return false;
            return roots.some((r) => isInside(r, real));
        });
        const hidden = entries.length - shown.length;
        const note = hidden > 0 ? `\n[${hidden} result(s) left out: they lead outside the project or are denied by config]` : "";
        // A broken symlink, or a file deleted between the walk and the stat, would
        // otherwise throw out of the whole tool.
        const sorted = shown
            .map((p) => ({ p, mtime: statMtime(p) }))
            .sort((a, b) => (b.mtime - a.mtime) || a.p.localeCompare(b.p))
            .map((x) => x.p);
        return ok((sorted.length === 0 ? "(no matches)" : sorted.join("\n")) + note);
    },
    preview: (input) => `Glob ${input.pattern}`,
};
/** The folders a pattern starts from: `{a,../b}/*` starts in two. */
function globBases(pattern, dir) {
    const bases = fg.generateTasks(pattern).map((t) => (path.isAbsolute(t.base) ? t.base : path.join(dir, t.base)));
    return [...new Set(bases)];
}
function statMtime(p) {
    try {
        return fs.statSync(p).mtimeMs;
    }
    catch {
        return 0;
    }
}
//# sourceMappingURL=glob.js.map