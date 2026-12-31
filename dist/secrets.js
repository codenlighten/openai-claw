import path from "node:path";
// File names that usually hold credentials. A list of names cannot be complete;
// it is there to stop the ordinary accident, not a determined search.
const SECRET_NAMES = [
    ".env",
    ".env.*",
    ".envrc",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "*.jks",
    "*.keystore",
    "*.kdbx",
    "id_rsa*",
    "id_ed25519*",
    "id_ecdsa*",
    "id_dsa*",
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".pgpass",
    ".htpasswd",
    ".git-credentials",
    "credentials.json",
    "secrets.json",
    "secrets.yml",
    "secrets.yaml",
    "secrets.toml",
];
/** Same shapes, but meant to be shared: `.env.example`, `id_rsa.pub`. */
const SHARED_ENV = ["example", "sample", "template", "dist", "defaults"];
const PUBLIC_NAMES = new RegExp(`^\\.env\\.(${SHARED_ENV.join("|")})$|\\.pub$`, "i");
const PATTERN = new RegExp(`^(${SECRET_NAMES.map((n) => n.replace(/\./g, "\\.").replace(/\*/g, ".*")).join("|")})$`, "i");
export function isSecretFile(p) {
    const name = path.basename(p);
    if (PUBLIC_NAMES.test(name))
        return false;
    // `~/.aws/credentials` has no telling name of its own.
    return PATTERN.test(name) || /(^|[\\/])\.aws[\\/]credentials$/i.test(p);
}
/**
 * One glob for every `.env.*` except the shared ones. ripgrep cannot express
 * "all but these" with a second glob: a positive one would limit the whole
 * search to it. So spell out each way a name can differ from the shared names.
 */
function privateEnvGlob() {
    const parts = [];
    const prefixes = new Set(SHARED_ENV.flatMap((w) => [...w].map((_, i) => w.slice(0, i))));
    for (const p of prefixes) {
        const next = new Set(SHARED_ENV.filter((w) => w.startsWith(p)).map((w) => w[p.length]));
        parts.push(`${p}[!${[...next].join("")}]*`);
        if (p)
            parts.push(p);
    }
    for (const w of SHARED_ENV)
        parts.push(`${w}?*`);
    return `.env.{${parts.join(",")}}`;
}
/**
 * ripgrep arguments that keep a search out of them. Must come after other globs.
 * Public SSH keys are skipped along with the private ones; nobody greps those.
 */
export function skipSecretsArgs() {
    const names = SECRET_NAMES.map((n) => (n === ".env.*" ? privateEnvGlob() : n));
    return [...names, "**/.aws/credentials"].flatMap((n) => ["--iglob", `!${n}`]);
}
//# sourceMappingURL=secrets.js.map