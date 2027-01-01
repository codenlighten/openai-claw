import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ProjectOverrides } from "./config.js";
import { isInside, realPath } from "./access.js";
import { filesOfCommand } from "./hook-files.js";

/**
 * One thing a project can make claw do or tell the model. Trust is remembered
 * per item, so a changed hook asks again and an unchanged one does not.
 */
export interface ProjectItem {
  /** Stable name. Content that changes under the same id is a changed item. */
  id: string;
  hash: string;
  /** What the trust prompt shows. */
  label: string;
}

const MAX_FILES = 2000;
const MAX_FILE_BYTES = 20 * 1024 * 1024;

const sha = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** A hash that equals no other: the item will always need asking about. */
const unverifiable = () => `unverifiable:${randomUUID()}`;

/** A file's content with its hash, so that what is used is what was checked. */
export function readProjectFile(file: string): { hash: string; content: Buffer } | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const content = fs.readFileSync(file);
    return { hash: sha(content), content };
  } catch {
    return null;
  }
}

/** The id under which a file below the workdir is remembered. */
export function projectFileId(workdir: string, file: string): string {
  return `file ${path.relative(workdir, file).split(path.sep).join("/")}`;
}

// Hooks are identified by content: any edit makes a new item.
function contentItem(kind: string, value: unknown, label: string): ProjectItem {
  const hash = sha(JSON.stringify(value));
  return { id: `${kind} ${hash.slice(0, 16)}`, hash, label };
}

export function hookItem(event: string, d: any): ProjectItem {
  const on = d?.matcher ? `${event}, ${d.matcher}` : event;
  return contentItem("hook", [event, d], `run a shell command on ${on}: ${d?.command ?? JSON.stringify(d)}`);
}

export function mcpItem(name: string, spec: any): ProjectItem {
  return { id: `mcp ${name}`, hash: sha(JSON.stringify(spec)), label: `start MCP server ${name}: ${JSON.stringify(spec)}` };
}

export function listProjectItems(workdir: string, settings: any, overrides?: ProjectOverrides): ProjectItem[] {
  const items: ProjectItem[] = [];
  const byContent = (kind: string, value: unknown, label: string) => void items.push(contentItem(kind, value, label));

  let runsCode = false;
  const commands: { command: string | string[]; cwd?: string }[] = [];
  for (const [event, defs] of Object.entries<any>(settings?.hooks ?? {})) {
    if (!Array.isArray(defs)) continue;
    for (const d of defs) {
      runsCode = true;
      items.push(hookItem(event, d));
      if (typeof d?.command === "string") commands.push({ command: d.command });
    }
  }
  for (const [name, spec] of Object.entries<any>(settings?.mcpServers ?? {})) {
    runsCode = true;
    items.push(mcpItem(name, spec));
    const argv = [spec?.command, ...(Array.isArray(spec?.args) ? spec.args : [])].filter((a) => typeof a === "string");
    if (argv.length) commands.push({ command: argv, cwd: typeof spec.cwd === "string" ? path.resolve(workdir, spec.cwd) : undefined });
  }
  if (settings?.notifications) {
    byContent("notifications", settings.notifications, `send notifications: ${JSON.stringify(settings.notifications)}`);
  }
  if (overrides?.baseURL !== undefined) {
    byContent("baseURL", overrides.baseURL, `send your API key and conversation to ${overrides.baseURL}`);
  }
  if (overrides?.permissionMode !== undefined) {
    byContent("permissionMode", overrides.permissionMode, `set the permission mode to ${overrides.permissionMode}`);
  }
  for (const rule of overrides?.allowedTools ?? []) byContent("allow", rule, `run without asking: ${rule}`);

  const claw = path.join(workdir, ".claw");
  const files = new Map<string, string>();
  const scan = { incomplete: false };
  for (const f of entries(path.join(claw, "agents"))) {
    if (f.endsWith(".md")) files.set(f, "tell the model about agent");
  }
  for (const dir of entries(path.join(claw, "skills"))) {
    if (!fs.existsSync(path.join(dir, "SKILL.md"))) continue;
    for (const f of filesIn(dir, scan)) files.set(f, "tell the model about skill file");
  }
  if (runsCode) {
    // Hook scripts usually live here. Editing one is as good as editing the hook.
    const known = new Set(["settings.json", "CLAW.md"].map((n) => path.join(claw, n)));
    for (const f of filesIn(claw, scan)) if (!known.has(f) && !files.has(f)) files.set(f, "use file");
  }
  addCommandFiles(workdir, commands, items, files, scan);
  for (const [file, what] of files) {
    const id = projectFileId(workdir, file);
    items.push({ id, hash: readProjectFile(file)?.hash ?? unverifiable(), label: `${what} ${id.slice("file ".length)}` });
  }
  if (scan.incomplete) {
    items.push({ id: "incomplete", hash: unverifiable(), label: "use more files than claw could list in full" });
  }
  return items;
}

/** Add what these commands run: files to `files`, package.json scripts to `items`. */
function addCommandFiles(
  workdir: string,
  commands: { command: string | string[]; cwd?: string }[],
  items: ProjectItem[],
  files: Map<string, string>,
  scan: { incomplete: boolean }
): void {
  const settingsFile = path.join(workdir, ".claw", "settings.json");
  const budget = { lookups: 0 };
  for (const { command, cwd } of commands) {
    const used = filesOfCommand(workdir, command, cwd, budget);
    for (const f of used.files) if (!files.has(f) && f !== settingsFile) files.set(f, "run or use");
    for (const [name, script] of used.scripts) {
      // Two folders can spell the same name; each content gets its own item.
      const item = { id: `script ${name}`, hash: sha(script), label: `run the package.json script ${name}: ${script}` };
      const same = items.filter((i) => i.id === item.id);
      if (same.some((i) => i.hash === item.hash)) continue;
      items.push(same.length ? { ...item, id: `${item.id} ${item.hash.slice(0, 16)}` } : item);
    }
    if (!used.complete) scan.incomplete = true;
  }
}

/** A module a script in .claw/ may load without naming it. Notes and state files there change freely. */
const CODE = /\.(sh|bash|zsh|ksh|[cm]?[jt]s|[jt]sx|py|rb|pl|php|lua|ps1)$/i;

/** id → hash of the code one hook runs, as it is on disk now. */
export function hookCode(workdir: string, command: string): Map<string, string> {
  const items: ProjectItem[] = [];
  const files = new Map<string, string>();
  const scan = { incomplete: false };
  const claw = path.join(workdir, ".claw");
  addCommandFiles(workdir, [{ command }], items, files, scan);
  if (command.includes(".claw") || [...files.keys()].some((f) => isInside(claw, f))) {
    for (const f of entries(claw)) {
      // Agents and skills are checked when they are read.
      if (["agents", "skills"].includes(path.basename(f))) continue;
      for (const p of isDirectory(f) ? filesIn(f, scan) : [f]) if (CODE.test(p)) files.set(p, "");
    }
  }
  const code = new Map(items.map((i) => [i.id, i.hash]));
  for (const f of files.keys()) code.set(projectFileId(workdir, f), readProjectFile(f)?.hash ?? UNREADABLE);
  if (scan.incomplete) code.set("incomplete", UNREADABLE);
  return code;
}

const UNREADABLE = "unreadable";

/** Does a list of approved items cover this entry of hookCode()? */
export function coversCode(approved: Record<string, string>, id: string, hash: string): boolean {
  const unseen = (name: string) => Object.hasOwn(approved, name) && approved[name].startsWith("unverifiable:");
  if (hash === UNREADABLE) return unseen(id);
  if (!Object.hasOwn(approved, id)) return unseen("incomplete") || Object.hasOwn(approved, `${id} ${hash.slice(0, 16)}`);
  // The suffix tells apart scripts of the same name, see addCommandFiles().
  return approved[id] === hash || Object.hasOwn(approved, `${id} ${hash.slice(0, 16)}`);
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** First match wins. */
export const INSTRUCTION_FILES = ["CLAUDE.md", "CLAW.md", path.join(".claw", "CLAW.md")];
const MAX_INSTRUCTION_CHARS = 20_000;

/** The project's instruction file: its trust item, and the text the model gets. */
export function projectInstructions(workdir: string): { item: ProjectItem; text: string } | null {
  const file = INSTRUCTION_FILES.map((n) => path.join(workdir, n)).find((f) => fs.existsSync(f));
  if (!file) return null;
  const read = readProjectFile(file);
  const text = read?.content.toString("utf8") ?? "";
  if (read && !text.trim()) return null;
  const id = projectFileId(workdir, file);
  const target = realPath(file);
  const link = isInside(realPath(workdir), target) ? "" : `, a link to ${target}`;
  const lines = text.trimEnd().split("\n").length;
  return {
    item: {
      id: `instructions ${id.slice("file ".length)}`,
      hash: read?.hash ?? unverifiable(),
      label: `give the model the instructions in ${id.slice("file ".length)} (${read ? `${lines} line${lines === 1 ? "" : "s"}` : "unreadable"}${link})`,
    },
    text: text.slice(0, MAX_INSTRUCTION_CHARS),
  };
}

function entries(dir: string): string[] {
  try {
    return fs.readdirSync(dir).sort().map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

/** Files below a folder, following links the way the loaders do, without looping. */
function filesIn(
  dir: string,
  scan: { incomplete: boolean },
  depth = 20,
  seen = new Set<string>(),
  out: string[] = []
): string[] {
  let names: string[];
  try {
    const real = fs.realpathSync(dir);
    if (seen.has(real)) return out;
    seen.add(real);
    names = fs.readdirSync(dir).sort();
  } catch {
    scan.incomplete = true;
    return out;
  }
  for (const name of names) {
    const p = path.join(dir, name);
    if (out.length >= MAX_FILES || depth === 0) {
      scan.incomplete = true;
      break;
    }
    let isDir = false;
    try {
      isDir = fs.statSync(p).isDirectory();
    } catch {}
    if (isDir) filesIn(p, scan, depth - 1, seen, out);
    else out.push(p);
  }
  return out;
}
