import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isInside, realPath } from "./access.js";
import type { ClawConfig } from "./config.js";
import { commandEnv } from "./env.js";
import { isSecretFile } from "./secrets.js";

// With `sandbox` on, a command the model runs cannot read the files that
// usually hold credentials. bubblewrap gives it its own view of the disk in
// which they are covered up. The network, and writing to what is visible, are
// not restricted: this is against accidents and ordinary commands a prompt
// injection might suggest, not against a program built to break out.

export interface ShellCommand {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** Below the home folder. Hidden as a whole. */
const CREDENTIAL_DIRS = [
  ".ssh", ".aws", ".azure", ".gnupg", ".kube", ".docker", ".password-store", ".openai-claw", ".claude", ".codex", ".mozilla", ".thunderbird",
  ".config/gh", ".config/glab-cli", ".config/gcloud", ".config/op", ".config/rclone", ".config/doctl",
  ".config/google-chrome", ".config/chromium", ".config/BraveSoftware", ".local/share/keyrings", ".local/share/containers", ".terraform.d",
];
const CREDENTIAL_FILES = [".bash_history", ".zsh_history", ".node_repl_history", ".python_history", ".psql_history", ".mysql_history", ".my.cnf", ".vault-token", ".cargo/credentials", ".cargo/credentials.toml", ".gem/credentials", ".m2/settings.xml", ".gradle/gradle.properties", ".config/hub", ".config/git/credentials"];
/** Ordinary home folders that hold toolchains, so builds need them. */
const TOOL_DIRS = ["go", "snap", "miniconda3", "anaconda3", "miniforge3", "Android"];
/** Of ~/.ssh, what ssh needs to use an agent. */
const SSH_PUBLIC = /^(config|known_hosts)$|\.pub$/;
const SECRET_VARIABLE = /(TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY)(_|$)|^DBUS_SESSION_BUS_ADDRESS$/i;

const NOTE = "# claw: this file may hold secrets, so it is hidden from this command\n";
const MAX_ENTRIES = 500_000;
const MAX_HIDDEN = 2_000;

const credentialDirs = () => CREDENTIAL_DIRS.map((d) => path.join(realPath(os.homedir()), d)).filter(isDir).map(realPath);

/** Why the sandbox cannot be used here, or null when it can. */
let problem: string | null | undefined;
export function sandboxProblem(config: ClawConfig): string | null {
  if (process.platform !== "linux") return "it needs Linux";
  if (isInside(realPath(config.workdir), realPath(os.homedir()))) return "the project folder contains your home folder; start claw in a project below it";
  if (credentialDirs().includes(realPath(config.workdir))) return "the project folder is one that holds credentials";
  if (problem === undefined) {
    const r = spawnSync("bwrap", ["--dev-bind", "/", "/", "--unshare-pid", "--proc", "/proc", "true"], { encoding: "utf8", timeout: 10_000 });
    problem = r.status === 0 ? null : (r.error as any)?.code === "ENOENT" ? "bubblewrap (bwrap) is not installed" : `bubblewrap does not work here: ${(r.stderr || r.error?.message || "unknown error").trim()}`;
  }
  return problem;
}

/**
 * How to run a command for the model. Throws when the sandbox is on and cannot
 * be set up: a command must never run without it unnoticed.
 */
export function shellCommand(config: ClawConfig, command: string, opts: { withSecrets?: boolean; background?: boolean } = {}): ShellCommand {
  const plain = { file: "bash", args: ["-c", command], env: commandEnv() };
  if (!config.sandbox || opts.withSecrets) return plain;
  const why = sandboxProblem(config);
  if (why) throw new Error(`the sandbox is on, but ${why}`);
  const args = [...view(config), "--chdir", path.resolve(config.workdir), "bash", "-c", command];
  // A background shell outlives claw, as it does without the sandbox.
  if (!opts.background) args.unshift("--die-with-parent");
  return { file: "bwrap", args, env: sandboxEnv(plain.env) };
}

function sandboxEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const passed = new Set((env.OPENAI_CLAW_ENV_PASSTHROUGH ?? "").split(",").map((s) => s.trim()));
  for (const name of Object.keys(env)) if (SECRET_VARIABLE.test(name) && !passed.has(name)) delete env[name];
  // Inside, root's files seem to belong to someone else, and ssh refuses its
  // system-wide settings for that. Naming a file makes it skip them.
  const own = path.join(os.homedir(), ".ssh", "config");
  env.GIT_SSH_COMMAND ??= `ssh -F ${fs.existsSync(own) ? "~/.ssh/config" : "/dev/null"}`;
  return env;
}

/** bwrap arguments for the covered-up view. Later mounts lie over earlier ones. */
function view(config: ClawConfig): string[] {
  const home = realPath(os.homedir());
  const [hidden, note] = covers(config);
  const credentials = credentialDirs();
  const ordinary = list(home)
    .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !TOOL_DIRS.includes(d.name))
    .map((d) => path.join(home, d.name));
  const roots = visibleRoots(config, home, ordinary, credentials);

  const args = ["--dev-bind", "/", "/", "--unshare-pid", "--proc", "/proc"];
  // Nobody may write there: it would seem to work and be gone afterwards.
  // (--remount-ro does that too, but costs most of a millisecond per folder.)
  const coverDir = (d: string) => void args.push("--perms", "0555", "--tmpfs", d);
  const coverCredentials = (below: string | null) => {
    for (const d of credentials) {
      if (below && (!isInside(below, d) || d === below)) continue;
      coverDir(d);
      if (path.basename(d) === ".ssh") for (const f of list(d)) if (SSH_PUBLIC.test(f.name)) args.push("--ro-bind", path.join(d, f.name), path.join(d, f.name));
    }
    const files = [...CREDENTIAL_FILES, ...list(home).map((f) => f.name).filter(isSecretFile)].map((f) => path.join(home, f));
    for (const f of files) if (isFile(f) && (!below || isInside(below, f))) args.push("--ro-bind", note, realPath(f));
  };

  for (const d of ordinary) coverDir(d);
  coverCredentials(null);
  for (const r of roots) args.push("--bind", r, r);
  for (const r of roots) coverCredentials(r);

  // The project is searched every time. A tool folder on PATH hardly changes.
  const current = [config.workdir, ...readableFolders(config)].map(realPath);
  const secrets = roots.flatMap((r) => {
    if (current.some((c) => isInside(r, c))) return secretsBelow(r);
    if (!toolSecrets.has(r)) toolSecrets.set(r, secretsBelow(r));
    return toolSecrets.get(r)!.filter(isFile);
  });
  if (secrets.length > MAX_HIDDEN) throw new Error(`there are more than ${MAX_HIDDEN} files to hide`);
  const ignored = gitLists(roots, secrets, ["check-ignore", "-z", "--stdin"]);
  // git would commit a readable stand-in as if it were the file. An unreadable
  // one makes `git add` stop and say so.
  for (const f of secrets) args.push("--ro-bind", ignored.has(f) ? note : hidden, f);

  // Services that read files or run commands for others, outside this view.
  const run = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`;
  const sockets = ["/run/docker.sock", "/run/containerd/containerd.sock", "/run/podman/podman.sock", ...["docker.sock", "podman/podman.sock", "bus", "systemd/private"].map((s) => path.join(run, s))];
  for (const s of new Set(sockets.filter((s) => fs.existsSync(s)).map(realPath))) args.push("--ro-bind", hidden, s);
  for (const d of [`/tmp/tmux-${process.getuid?.()}`, path.join(run, "keyring")]) if (isDir(d)) coverDir(d);
  return args;
}

const repos = new Map<string, string[]>();
const toolSecrets = new Map<string, string[]>();

/** Folders the user lets claw read, by a rule like `Read(/a/**)`. */
const readableFolders = (config: ClawConfig) => config.allowedTools.flatMap((rule) => /^(?:Read|Write|Edit)\((\/.+)\/\*\*\)$/.exec(rule)?.[1] ?? []);

/** Folders that stay visible although they may lie in a covered one. */
function visibleRoots(config: ClawConfig, home: string, ordinary: string[], credentials: string[]): string[] {
  const workdir = realPath(config.workdir);
  const roots = [workdir];
  let repo = repos.get(workdir);
  if (!repo) {
    const git = spawnSync("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], { cwd: workdir, encoding: "utf8" });
    // The whole repository, and for a worktree the .git folder it belongs to.
    repo = git.status === 0 ? git.stdout.trim().split("\n") : [];
    if (repo.length) repos.set(workdir, repo);
  }
  roots.push(...repo);
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const real = realPath(dir);
    const inside = (c: string) => isInside(c, real);
    if (credentials.some(inside)) roots.push(dir);
    // Programs in x/bin need x/lib.
    else if (ordinary.some(inside)) roots.push(/^s?bin$/.test(path.basename(dir)) && realPath(path.dirname(dir)) !== home ? path.dirname(dir) : dir);
  }
  roots.push(...readableFolders(config));
  const real = [...new Set(roots.filter(isDir).map(realPath))].filter((r) => !isInside(r, home) && !credentials.includes(r));
  // Only the outermost: one mount is enough, and the files in it are looked up once.
  return real.filter((r) => !real.some((o) => o !== r && isInside(o, r)));
}

/** Files below `root` to cover: secret by name and not already part of the repository. */
function secretsBelow(root: string): string[] {
  // The .git folder of a worktree: objects, no secret files.
  if (isFile(path.join(root, "HEAD")) && isDir(path.join(root, "objects"))) return [];
  const found = new Set<string>();
  const dirs = [root];
  let entries = 0;
  while (dirs.length) {
    const dir = dirs.pop()!;
    for (const e of list(dir)) {
      if (++entries > MAX_ENTRIES) throw new Error(`${root} has too many files to look through for secrets`);
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && e.name !== ".git") dirs.push(p);
      } else if (isSecretFile(p) && isFile(p) && !isPublicPem(p)) found.add(realPath(p));
    }
  }
  const inodes = new Set([...found].map((f) => fs.statSync(f)).filter((s) => s.nlink > 1).map((s) => `${s.dev}:${s.ino}`));
  if (inodes.size) {
    // The same file under another name.
    const again = [root];
    while (again.length) {
      const dir = again.pop()!;
      for (const e of list(dir)) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) again.push(p);
        else if (e.isFile()) {
          const s = fs.statSync(p);
          if (s.nlink > 1 && inodes.has(`${s.dev}:${s.ino}`)) found.add(p);
        }
      }
    }
  }
  const files = [...found];
  const tracked = gitLists([root], files, ["--literal-pathspecs", "ls-files", "-z", "--", ...files.filter((f) => isInside(root, f))]);
  return files.filter((f) => !tracked.has(f));
}

/** Certificates are public, and hiding a CA bundle breaks every https request. */
function isPublicPem(p: string): boolean {
  if (!/\.pem$/i.test(p)) return false;
  try {
    return fs.statSync(p).size < 5_000_000 && !fs.readFileSync(p, "latin1").includes("PRIVATE KEY");
  } catch {
    return false;
  }
}

/** Absolute paths that a git command prints for these files. */
function gitLists(roots: string[], files: string[], args: string[]): Set<string> {
  const out = new Set<string>();
  for (const cwd of files.length ? roots : []) {
    const below = files.filter((f) => isInside(cwd, f));
    if (!below.length) continue;
    const r = spawnSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd, input: below.join("\0"), encoding: "utf8", maxBuffer: 1 << 26 });
    for (const f of (r.stdout ?? "").split("\0")) if (f) out.add(path.resolve(cwd, f));
  }
  return out;
}

/** What secret files are replaced with: one nobody can read, and one that says why. */
function covers(config: ClawConfig): [hidden: string, note: string] {
  const dir = path.join(realPath(config.homeDir), "sandbox");
  const files: [string, string] = [path.join(dir, "hidden"), path.join(dir, "note")];
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(files[0])) fs.writeFileSync(files[0], "", { mode: 0o000 });
  fs.writeFileSync(files[1], NOTE);
  return files;
}

function list(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}
function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}
