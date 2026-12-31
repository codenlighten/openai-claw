import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClawConfig } from "./config.js";
import { isSecretFile } from "./secrets.js";

/** A place a file tool wants to touch, as the model named it. */
export interface PathTarget {
  path: string;
  /** Everything below the path too (a search or a listing). */
  tree?: boolean;
  write?: boolean;
}

/** The same place with links resolved, checked against the project. */
export interface PathAccess {
  path: string;
  tree: boolean;
  write: boolean;
  /** Needs its own approval: outside the project, or a file that can run code. */
  outside: boolean;
  /** Reads a file that usually holds credentials. Asks wherever it is. */
  secret: boolean;
}

/**
 * Where a path really leads, links included. Works for files that do not exist
 * yet, and for a dangling link, which a write would create at its target.
 */
export function realPath(p: string, depth = 0): string {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync.native(abs);
  } catch {}
  const parent = path.dirname(abs);
  if (parent === abs || depth > 40) return abs;
  try {
    return realPath(path.resolve(realPath(parent), fs.readlinkSync(abs)), depth + 1);
  } catch {}
  return path.join(realPath(parent, depth), path.basename(abs));
}

export function isInside(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/** Folders the file tools may read freely: the project and claw's own notes. */
export function freeReadRoots(config: ClawConfig): string[] {
  return [
    config.workdir,
    config.memoryDir,
    ...["skills", "agents", "plugins"].map((d) => path.join(config.homeDir, d)),
  ].map((r) => realPath(r));
}

export function resolveAccess(config: ClawConfig, targets: PathTarget[]): PathAccess[] {
  const project = realPath(config.workdir);
  const readable = freeReadRoots(config);
  return targets.map((t) => {
    const named = path.resolve(config.workdir, t.path);
    const real = realPath(named);
    const write = t.write === true;
    const outside = write
      ? !isInside(project, real) || runsLater(project, real) || runsLater(path.resolve(config.workdir), named) || isTrustedCode(config, project, real)
      : !readable.some((r) => isInside(r, real));
    // A search aimed at a single file reads that file and nothing below it.
    const tree = t.tree === true && !isFile(real);
    const secret = !write && !tree && (isSecretFile(real) || isSecretFile(named));
    return { path: real, tree, write, outside, secret };
  });
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** A file the project was trusted with: a script its hooks run, say. */
function isTrustedCode(config: ClawConfig, project: string, p: string): boolean {
  return Object.keys(config.approvedProjectItems ?? {}).some((id) => {
    if (id.startsWith("file .claw/")) return false; // covered already
    const file = id.startsWith("file ") ? id.slice("file ".length) : id.startsWith("script ") ? packageFile(id) : null;
    return file !== null && realPath(path.join(project, file)) === p;
  });
}

/** Where the script of an item like `script web: lint` is written. */
function packageFile(id: string): string {
  const at = id.lastIndexOf(": ");
  return path.join(at < 0 ? "" : id.slice("script ".length, at), "package.json");
}

/** Git hooks and claw's own project settings run commands the next time either is used. */
function runsLater(root: string, p: string): boolean {
  const parts = path.relative(root, p).toLowerCase().split(path.sep);
  if (parts.includes(".git") || parts.includes(".claw")) return true;
  // The same files under another name, when one of these is a link.
  return [".git", ".claw", ".claw/settings.json"].some((n) => isInside(realPath(path.join(root, n)), p));
}

/** The rule that grants exactly this access: `Read(/a/b)` or `Read(/a/**)`. */
export function accessKey(a: PathAccess): string {
  const p = a.tree ? `${a.path.endsWith(path.sep) ? a.path.slice(0, -1) : a.path}/**` : a.path;
  return `${a.write ? "Write" : "Read"}(${p})`;
}

function parseRule(rule: string, write: boolean, base?: string): { path: string; tree: boolean } | null {
  const m = rule.match(/^(Read|Write|Edit)\((.+)\)$/s);
  if (!m || (m[1] === "Read") === write) return null;
  if (m[2] === "**") return { path: path.parse(process.cwd()).root, tree: true };
  const tree = m[2].endsWith("/**");
  let p = tree ? m[2].slice(0, -3) || "/" : m[2];
  if (p === "~" || p.startsWith("~/")) p = path.join(os.homedir(), p.slice(1));
  // An allow rule is shared by all projects, so a relative path would mean
  // something different in each. For a deny rule that is the useful reading.
  if (!path.isAbsolute(p) && base === undefined) return null;
  return { path: realPath(path.resolve(base ?? "/", p)), tree };
}

/** Does an allow rule cover all of this access? */
export function ruleCovers(rule: string, a: PathAccess): boolean {
  const r = parseRule(rule, a.write);
  if (!r) return false;
  // Allowing a folder, or every folder, is not a decision about the keys in it.
  if (a.secret && r.tree) return false;
  return r.tree ? isInside(r.path, a.path) : !a.tree && r.path === a.path;
}

/** Does a deny rule touch any of it? A search above a denied folder counts. */
export function ruleTouches(rule: string, a: PathAccess, workdir: string): boolean {
  const r = parseRule(rule, a.write, workdir);
  if (!r) return false;
  return (r.tree ? isInside(r.path, a.path) : r.path === a.path) || (a.tree && isInside(a.path, r.path));
}

/** Path rules know one wildcard, a final `/**`. Others would match nothing. */
export function isUnsupportedPathRule(rule: string): boolean {
  const m = rule.match(/^(?:Read|Write|Edit)\((.*)\)$/s);
  return !!m && m[1] !== "**" && (m[1] === "" || /[*?{[]/.test(m[1].replace(/\/\*\*$/, "")));
}
