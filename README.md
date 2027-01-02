# openai-claw

> **An auditable AI agent CLI.** Every tool action is recorded, signed with a post-quantum (NIST FIPS-204 ML-DSA-65) key, hashed into a deterministic Merkle tree, and optionally Bitcoin-timestamped via OpenTimestamps — independently verifiable by anyone with a small standalone audit-side package (~11 kB) and standards-compliant tooling (`ots verify`). No trust required in the runtime agent, the model provider, or the operator.

A Claude-Code-style TypeScript CLI agent powered by OpenAI's `gpt-6-luna` (or any chat-completions-compatible model) — but the audit story is the actual product.

```
$ claw audit verify session.attest.json --proofs ./proofs
Claw audit verification

  Cryptography
    ✓ format                ✓ leafContinuity       ✓ merkleRoot
    ✓ ML-DSA-65 signature   ✓ sessionAlignment     ✓ anchorDigest

  Identity
    publicKeyId:   TSR2Wtuvy-3Ls1Ov
    suiteId:       ml-dsa-65
    leafCount:     6
    merkleRoot:    545fde095bf6ee9a682a602f69212d1feaf5169cc0cff9aa200e78511c3dbbdf

  OpenTimestamps proofs
    ✓ sample-session.alice.ots   v1 sha256, 237 bytes, pending
    ✓ sample-session.bob.ots     v1 sha256, 235 bytes, pending
    ✓ sample-session.finney.ots  v1 sha256, 256 bytes, pending

  Result
    ✓ Claw-side audit trail is valid
    ✓ OpenTimestamps proofs are well-formed
```

---

## Audit quickstart

The audit story is reproducible in five commands. The full reproducible demo (with committed fixtures) lives in [`examples/audit-demo`](./examples/audit-demo/). The protocol and threat model are described in the whitepaper, [No Trust in the Agent](./WHITEPAPER.md).

```bash
npm install -g @smartledger.technology/openai-claw
claw attest init                                     # one-time: generate a PQ keypair
claw -p "write a hello world script"                 # session is signed automatically
claw attest anchor <session-id>                      # submit digest to OpenTimestamps
claw attest export-ots <session-id> --out ./proofs   # standards-compliant .ots files
claw audit verify <session-id> --proofs ./proofs     # one beautiful command
```

For independent verification with no claw runtime:

```bash
npm install @smartledger.technology/openai-claw-verify   # ~11 kB
# then call verifyAttestation() against any sidecar

# For the Bitcoin side, use the standard client. The timestamped message is the
# canonical JSON of the signed header, which never exists as a file — so pass
# the digest (it is `anchor.digest` in the sidecar) rather than a target file:
ots verify -d $(jq -r .anchor.digest <session-id>.attest.json) proofs/<session-id>.alice.ots
```

---

## What is proven

1. **The session existed at or before a Bitcoin block time.** The sha256 of the signed attestation header is submitted to three independent OpenTimestamps calendars and becomes Bitcoin-anchored within ~3 hours.
2. **The leaves match the deterministic Merkle root.** Recomputing the root from the leaves matches the value the signature was made over.
3. **The Merkle root was signed by the local ML-DSA-65 identity.** Post-quantum (NIST FIPS-204) signature verifies under the public key embedded in the sidecar.
4. **The `.ots` files are independently parseable** by the standard OpenTimestamps tool — claw is not in the verification path.
5. **The audit-side package verifies without trusting the runtime agent.** `@smartledger.technology/openai-claw-verify` has zero dependency on claw, OpenAI, or the model.
6. **The transcript is exactly what was signed.** When `session.json` is present, `sessionAlignment` fails on any change to the conversation: a prompt, reply, tool call or tool result that was edited, moved, added or removed, or a different system prompt. It names the message when it can.
7. **That every MCP tool call was preceded by an attachment, an advertisement and a consent record.** When the agent uses an `mcp__<server>__<tool>` capability, `mcp_attach`, `mcp_tool_offered` and `permission_decision` leaves — carrying the server fingerprint, the tool schema hash and the consent decision — are signed into the same Merkle tree ahead of the call. The `mcpProvenance` check is **structural**: it proves those leaves exist in that order. See "What is not proven" for the limit.

## What is not proven

This honesty is what makes the project defensible:

1. **The AI's answer was correct.** Verification proves the agent acted as the sidecar says. It does not prove the text was true.
2. **The user intended every action the AI took.** Verification proves what happened, not what was wanted.
3. **The terminal environment was clean.** If the local machine was compromised at the time of the session, the attestor could have been fed false data — the signature would still verify.
4. **The model was honest internally.** Verification covers the I/O boundary. It says nothing about model alignment, hallucination, or intent.
5. **Bitcoin block confirmation, immediately.** Initial OTS proofs are pending — they become Bitcoin-confirmed after the calendars' daily merge (~3 hours). Run `ots upgrade <file>.ots` after that to fetch the completed proof, then `ots verify -d <digest> <file>.ots`. Confirming the block itself needs a Bitcoin node; `claw attest export-ots` prints the exact commands with the digest filled in.
6. **That an MCP tool call's provenance leaves describe *that* call.** Leaves store payload *hashes*, so the verifier cannot read them: it confirms an `mcp_attach`, an `mcp_tool_offered` and a `permission_decision` precede each MCP call, but not that they refer to the same server and tool, nor that the consent was granted rather than refused. Binding them by content requires `session.json` to record MCP events too — tracked for a follow-up.
7. **Anything about the transcript, unless you supply it.** The signature covers leaf hashes, not session text. `claw audit verify` only reports `sessionAlignment` when the matching `session.json` is present; without it, a verified sidecar says a session of that shape occurred, not what was in it.
8. **The model's reasoning.** With reasoning models, `session.json` also holds encrypted reasoning items so a session can resume. The audit notices if they change, but nobody except the provider can read them.
9. **What was said before a compaction.** Compaction replaces older messages with a summary. The summary is signed; the messages it replaced are no longer in the transcript, so nothing can be compared.
10. **Order and tool output in older sessions.** Sessions signed before claw 0.11 did not record enough to check these. They still verify, and `claw audit verify` says what was not compared.

---

## Comparison

| Capability                 | Claude Code | OpenAI Codex-style tools | Aider | openai-claw |
| -------------------------- | :---------: | :----------------------: | :---: | :---------: |
| Agent CLI                  |     yes     |           yes            |  yes  |     yes     |
| Tool use                   |     yes     |           yes            |  yes  |     yes     |
| Persistent session log     |     yes     |        partial           |  yes  |     yes     |
| **Signed session log**     |     no      |            no            |  no   |     yes     |
| **Deterministic Merkle root** |  no      |            no            |  no   |     yes     |
| **Post-quantum signature** |     no      |            no            |  no   |     yes     |
| **OpenTimestamps export**  |     no      |            no            |  no   |     yes     |
| **Bitcoin-verifiable**     |     no      |            no            |  no   |     yes     |

> To our knowledge, this is the first npm-published AI agent CLI with signed Merkle session attestations and standards-compliant OpenTimestamps export. Please open an issue if you have a counter-example — we'd genuinely like to hear about it.

---

## Audit architecture

```
            user prompts   tool calls   tool results   assistant text
                  \           |              |               /
                   +---------- leaves ------+-+-------------+
                                  |
                                  v
                          deterministic Merkle root
                                  |
                                  v
                  ML-DSA-65 (NIST FIPS-204, post-quantum)
                                  |
                                  v
                       sha256(canonical-JSON(header))
                                  |
                  +---------------+--------------+
                  v               v              v
              alice.btc        bob.btc       finney
              calendar         calendar     calendar
                  \               |              /
                   +--- daily merge into Bitcoin ----+
                                  |
                                  v
                            Bitcoin block
                          (~3 hours later)
```

The runtime agent (claw) and the audit-side verifier (`@smartledger.technology/openai-claw-verify`) are deliberately separate packages so an auditor never installs the thing they're auditing.

| Surface | Package | Size | Job |
|---|---|---|---|
| Runtime agent | [`@smartledger.technology/openai-claw`](https://www.npmjs.com/package/@smartledger.technology/openai-claw) | ~111 kB | Run the agent, produce signed sidecars |
| Audit-side verifier | [`@smartledger.technology/openai-claw-verify`](https://www.npmjs.com/package/@smartledger.technology/openai-claw-verify) | ~11 kB | Recompute Merkle, verify signature, check anchor digest |
| Crypto primitives | [`@smartledger/crypto`](https://www.npmjs.com/package/@smartledger/crypto) | ~484 kB | ML-DSA-44/65/87, dual-stack ECDSA |
| OTS chain proof | `opentimestamps-client` (Python) | external | Pull the Bitcoin block attestation, prove inclusion |

---

## Attestation commands

```
claw attest init                          generate a fresh ML-DSA-65 keypair
claw attest status                        suite, key id, file path
claw attest pubkey                        print the base64 public key
claw attest anchor <id> [--all]           submit header digest to OTS calendars
claw attest export-ots <id> [--out=DIR]   write standards-compliant .ots files
claw verify <id> [--strict]               verify a single session by id
claw audit verify <sidecar|id> [--proofs=DIR]
                                          unified report: crypto + anchor + .ots

claw identity show                        fingerprint, suite, file path
claw identity fingerprint                 just the fingerprint
claw identity export-public               base64 public key
```

The private key lives in `~/.openai-claw/keys/attestor.json` at mode `0600`. Treat it like `~/.ssh/id_ed25519` — it is your signing identity and is not recoverable from the public key. Back it up off-machine.

Resumed sessions (`--continue`) currently skip attestation and preserve any existing sidecar; see the roadmap below.

---

## Agent capabilities

Alongside the audit story, claw is a full coding agent — competitive surface with Claude Code, Codex-style CLIs, and Aider:

- **Interactive UI** — ink-based TUI by default; pass `--no-tui` for the readline REPL fallback. Streaming output, `Ctrl-C` to abort a turn.
- **Core tools** — `Read`, `Write`, `Edit`, `Bash`, `Grep` (ripgrep), `Glob`, `LS`, `WebFetch`, `WebSearch`, `Task`, `TodoWrite`, plus background-shell `BashOutput` / `KillShell`
- **Permission system** — `ask` / `acceptEdits` / `bypassPermissions` / `plan` modes; allowlist + denylist via `settings.json`. "Always" / "save" answers scope to the described key (e.g. `Bash(npm:*)`) rather than the bare tool name.
- **Subagents** — `Task` tool spawns an isolated agent. Built-in `general-purpose` / `explore` plus a frontmatter-driven registry. Optional `isolation: "worktree"` runs the subagent in a temp git worktree and returns a sanitized diff (sensitive paths like `.env`, `*.pem`, `id_rsa` are redacted). Each result starts with a JSON record of what claw saw the subagent do (files edited with its edit tools, commands and exit codes), and a later task can be given earlier results by id.
- **Plan mode** — read-only investigation, no mutations until approved
- **Hooks** — `PreToolUse` / `PostToolUse` / `UserPromptSubmit` / `Stop` / `SessionStart` / `SessionEnd` / `PreCompact` / `SubagentStop` shell hooks (exit 2 = block). Tool hooks also see what subagents do; `cwd` in the payload says where
- **Project trust gate** — before a repo can run commands through `.claw/`, instruct the model through `CLAUDE.md`, `CLAW.md`, agents or skills, send notifications, redirect your API key or loosen permissions, claw lists what it asks for. Your answer is remembered for exactly that content: when it changes, claw asks again and shows what is new. `claw trust` reviews a project without starting a session, `--yes` approves it from a script, `--revoke` forgets it.
- **Skills** — Markdown skill files with frontmatter, invoked as `/skill-name`
- **Persistent memory** — `MEMORY.md` index + per-entry frontmatter files
- **Sessions** — every run is saved under `~/.openai-claw/projects/<slug>/sessions/`; `--continue`, `/sessions`, `/fork` restore or branch them
- **Context compaction** — older turns are summarized as the conversation approaches the model's context window
- **Semantic index (RAG)** — `/index` embeds the working tree with `text-embedding-3-small`; the agent can query via the `Semantic` tool
- **Cost tracking** — per-turn cost is logged to `cost.log` and surfaced via `/cost` and the optional dashboard
- **MCP** — stdio and streamable-HTTP MCP clients; remote tools wrapped as `mcp__<server>__<tool>`
- **Plugins** — `claw install <git-url>` / `claw uninstall <name>` / `claw plugins [list|search|trust|untrust]`
- **Auto-PR** — `claw pr "<task>"` runs the agent in an isolated git worktree, commits, pushes and opens a draft PR. Your working tree is never touched, and the run is attested like any other session.
- **Dashboard** — `claw dashboard` serves a loopback-only web UI for cost, sessions, evals
- **Notifications** — desktop notifications for long-running tools and session completion
- **Self-review** — `/review` asks the agent to critique the current branch's diff
- **Evals** — `npm run eval` runs 16 scenario-based regression cases against the agent in sandboxed repos (real model calls, so it costs money); add `-- --sandbox` to run their commands in the sandbox
- **Spending limit** — `--max-cost 2`, `/budget 2`, or `"maxCostUSD": 2` in `settings.json` stops claw before the next model call once that many dollars were spent since it started. Subagents, summaries, the search index and repeated replies count too. Calls already running are finished, so the total can end a little higher. Prices come from a built-in table; for other models add `"prices": {"name": {"inputUSDPerMtok": 1, "outputUSDPerMtok": 4}}` to `~/.openai-claw/settings.json`. A project's settings can lower your limit, not raise it. Paid search providers and MCP servers are not counted
- **Changed tests** — when a run changed or removed tests that were there before, in a git repository, claw first sends the model back once to check them against the original lines (`"checkChangedTests": false` in `~/.openai-claw/settings.json` turns that off), and names what is still changed at the end, whatever the model says about it; `claw pr` puts them in the pull request
- **Same mistake elsewhere** — before it finishes a bug fix, claw is told to look for the same mistake in the rest of the project, fix clear cases and say so. On four small test projects with a second copy of the bug, runs that fixed both went from 13, 5, 20 and 0 of 20 to 20, 20, 20 and 11 of 20; the last one has its second copy in another file. On four more, where similar code was different on purpose, it changed none of it in 80 runs. Measured with `gpt-6-luna` on small projects only
- **Shell escape** — prefix any input with `!` to run it directly in the shell
- **One-shot mode** — `claw -p "your prompt"` runs once and prints the answer

---

## Install

```bash
npm install -g @smartledger.technology/openai-claw
```

You'll also want `ripgrep` for the `Grep` tool:

```bash
sudo apt install ripgrep      # Debian/Ubuntu
brew install ripgrep          # macOS
```

For audit verification with the standard OTS tool:

```bash
pipx install opentimestamps-client
# or:
python3 -m venv /tmp/ots-venv && /tmp/ots-venv/bin/pip install opentimestamps-client
```

## Configure

The only required setting is your OpenAI API key:

```bash
export OPENAI_API_KEY=sk-...
```

Optional environment overrides:

| Variable | Purpose |
| -------- | ------- |
| `OPENAI_CLAW_MODEL` | Model to use (default `gpt-6-luna`) |
| `OPENAI_CLAW_API` | Force `responses` or `chat`. Default: the Responses API for `api.openai.com`, Chat Completions for any other base URL |
| `OPENAI_CLAW_REASONING_EFFORT` | `none` to `max`, for reasoning models (default: the model's own). Reasoning is billed as output |
| `OPENAI_BASE_URL` | Alternative API base (Azure, vLLM, OpenRouter, …) |
| `OPENAI_CLAW_SEARCH_PROVIDER` | `duckduckgo` (default) or `tavily` |
| `TAVILY_API_KEY` | API key for Tavily web search |
| `OPENAI_CLAW_ENV_PASSTHROUGH` | Names claw would withhold from commands, such as `OPENAI_API_KEY`, that they should get (comma-separated) |
| `OPENAI_CLAW_MCP_ENV_PASSTHROUGH` | Extra env var names to expose to MCP servers (comma-separated) |
| `OPENAI_CLAW_STRICT_TOOLS` | Set to `0` to disable strict-mode tool schemas |

Persistent settings live in `~/.openai-claw/settings.json` and (per project) `<workdir>/.claw/settings.json`. Project settings win, but three of them wait for the trust prompt: `baseURL`, `permissionMode` and `allowedTools`.

From a `.env` in the working directory, claw reads only `OPENAI_API_KEY`, `OPENAI_CLAW_MODEL`, `OPENAI_CLAW_API`, `OPENAI_CLAW_REASONING_EFFORT`, `OPENAI_CLAW_STRICT_TOOLS`, `OPENAI_CLAW_SEARCH_PROVIDER` and `TAVILY_API_KEY`, plus `OPENAI_BASE_URL` once the project is trusted. Put anything else in your shell or `~/.openai-claw/.env`.

## Security model

What the sandbox actually is, so you can judge it:

- **Tool permissions.** Rules match a *key*: `Read`, `Bash(npm:*)`, `WebFetch(example.com)`. A reusable `Bash(x:*)` key is minted only for a command line that claw can read in full and that runs one plainly-named program. Chains, substitutions, redirections, `VAR=… cmd`, wrappers such as `env`, `sudo` and `bash -c`, and anything it cannot parse are keyed to that exact command and prompt again when they change. The program's path is part of the key, so approving `git` does not approve `./git`.
- **Deny rules are a guardrail, not a sandbox.** `Bash(rm:*)` is tested against every program a command line visibly starts, including inside `bash -c '…'`, `$( )`, `xargs` and `find -exec`. If a line cannot be read in full, a blanket `Bash` allow does not cover it while `Bash(…)` deny rules exist: claw asks, and a run with nobody to ask refuses. A script, a Makefile or `python -c` can still run a denied program.
- **WebFetch approval is per host.** A redirect to a different host is reported to the model, not followed, so it needs its own approval.
- **`--sandbox` hides credentials from commands (Linux, off by default).** An approved command can normally read whatever you can. With `--sandbox`, or `"sandbox": true` in `~/.openai-claw/settings.json`, it runs under [bubblewrap](https://github.com/containers/bubblewrap) and does not see `.env` files and keys in the project, folders such as `~/.ssh` and `~/.aws`, the logins of `gh`, Docker and cloud tools, variables named like a token or password, or your other projects. A command that needs one of these can ask with `with_secrets`; you approve each such command, and no `Bash` rule or permission mode does it for you.
  - It does not cover files that git tracks, git history, `node_modules`, secrets in files with ordinary names, or places outside your home folder. It does not limit the network, your SSH agent, or what a command changes. Hooks, MCP servers and `!` commands run outside it.
  - Inside it, `git add` stops at a secret file that git does not ignore, and processes started with `&` end with the command; use a background shell.
  - To show a command another folder, allow claw to read it: `"allowedTools": ["Read(/path/to/folder/**)"]`.
  - If it cannot work, claw says why and does not start. Ubuntu 24.04 blocks bubblewrap by default.
- **Commands do not get claw's keys.** Shell commands, background shells and project hooks run without `OPENAI_API_KEY`, `TAVILY_API_KEY` and anything claw read from a `.env` file. If your tests need one of these, name it in `OPENAI_CLAW_ENV_PASSTHROUGH`. Other variables of your shell are passed on. This stops accidents, not a command that looks for the key: it can still read `.env` or, if you exported the key in your shell, claw's own process. Your own hooks and `!` commands get the full environment.
- **MCP subprocesses get a filtered environment.** Only what a server needs to run (`PATH`, `HOME`, locale, …) plus whatever its own `env` block declares. `OPENAI_API_KEY` and everything else in your shell is withheld; widen it deliberately with `OPENAI_CLAW_MCP_ENV_PASSTHROUGH`.
- **File access stops at the project.** Read, LS, Grep and Glob work freely inside the working directory and claw's own memory, skills, agents and plugins. Anywhere else asks first, in every mode except `bypassPermissions`, and links are followed to where they really lead. Writes outside the project, into `.git/` or into `.claw/` always ask, even with `acceptEdits` or a bare `Write` rule, because those files can run commands later.
- **Secret files ask, wherever they are.** Reading `.env`, private keys, `.npmrc`, `credentials.json` and similar names asks for that exact file, also inside the project and also when a folder rule covers it. Grep skips them and the semantic index leaves them out. This goes by file name, so a password in `config.ts` is not noticed.
- **Project instructions need approval.** `CLAUDE.md` or `CLAW.md` reaches the model only as you approved it. After an edit claw asks at the next start, and a session keeps the text it began with. Without an answer the session runs without them; approved hooks and servers keep working.
- **Path rules.** `Read(/usr/include/**)`, `Read(~/notes.md)` and `Write(/tmp/out/**)` work in `allowedTools` and `deniedTools`; a `Write` rule covers Edit too. The only wildcard is a final `/**`. Deny rules may be relative to the project (`Read(.env)`), and a search that would include a denied path is refused as a whole.
- **Project-level hooks, MCP servers, notifications, endpoint and permission settings need trust.** A cloned repository could otherwise redirect your API key or switch off prompts. Approval is stored per item with a hash of its content, including every file in `.claw/` when the project has hooks or MCP servers. It also covers the project files a hook or server command names, wherever they are, and follows them through shell scripts, makefiles and `package.json` scripts. The model must ask before it writes to one of these files. Non-interactive runs deny; approve with `claw trust` first.
- **Plugin MCP servers need a second, explicit step.** `claw install` never registers them — it prints what they would run. `claw plugins trust <name>` registers them, `claw plugins untrust <name>` removes them. This is separate because plugin servers land in *user* settings and so apply to every project.
- **What the hook check cannot see.** claw reads a command, it does not run it. It misses file names put together at run time, wildcards, and modules that a Node or Python script imports. The code behind a project's hooks is checked again before each run. If it changed, claw leaves the hook out, and a `PreToolUse` or `UserPromptSubmit` hook blocks until you review the change with `claw trust` in another terminal. What changes while a hook runs counts as written by the hook and needs no review. A guard hook that times out (30 seconds) or cannot start also blocks. An MCP server is checked only when it starts.
- **A project cannot write to your system prompt without consent.** `.claw/agents/*.md` and `.claw/skills/*/SKILL.md` are loaded only after the trust prompt — an agent definition's description otherwise reaches the model through the Task tool catalog before you type anything.
- **The dashboard binds loopback only.** It serves whole transcripts with no authentication. It answers only to `localhost`, an IP address or the host you configured, which blocks DNS rebinding from a website.

Not in scope: claw does not sandbox the filesystem or network of the commands you approve. The file rules above bind claw's own tools: an approved `cat` can read anything you can. Approving a command runs it with your privileges.

## Use

Start the TUI in any project directory:

```bash
cd ~/some-project
claw
```

One-shot:

```bash
claw -p "summarize what this repo does in one paragraph"
```

A typical interactive turn looks like:

```
> fix the typo in src/server.ts around line 42

▸ Read src/server.ts
▸ Edit src/server.ts
  @@ -42,1 +42,1 @@
  -    cosole.log("starting server");
  +    console.log("starting server");

Fixed: `cosole` → `console` on line 42.

● openai-claw model=gpt-6-luna tokens=4127 $0.0003
```

Parallel tool calls (e.g. reading ten files at once), background bash shells, slash commands (`/sessions`, `/fork`, `/index`, `/review`, …), and persistent sessions all work as you'd expect.

If `claw attest init` has been run, every session — one-shot, REPL, or TUI — writes a signed sidecar automatically.

---

## Project layout

```
src/
├── index.ts              CLI entry (run, install, pr, dashboard, attest, verify, audit, identity)
├── agent.ts              tool-calling loop + streaming
├── client.ts             OpenAI SDK wrapper (retry, error classification)
├── config.ts             config loading + settings.json merging + file lock
├── trust.ts              per-project trust prompt for hooks/MCP
├── session.ts            save/load/list/fork sessions
├── cost.ts               model pricing + cost.log writer/reader
├── subagent.ts           Task tool runner + worktree isolation + diff redaction
├── attest/               attestation surface
│   ├── identity.ts       ML-DSA-65 keypair, on-disk mode 0600
│   ├── attestor.ts       live event collection + signing
│   ├── anchor.ts         OpenTimestamps calendar HTTP client
│   ├── ots-file.ts       spec-compliant .ots serialization
│   ├── runtime.ts        SessionAttestor — UI-agnostic wrapper
│   └── index.ts          facade re-exporting from openai-claw-verify
├── tools/                Read, Write, Edit, Bash (fg+bg), Grep, Glob, LS,
│                         WebFetch, WebSearch, Task, TodoWrite, Semantic
├── permissions/          ask/allow/deny + interactive prompt
├── memory/               listMemories/writeMemory + compaction.ts
├── hooks/                shell hooks driven by settings.json
├── skills/               SKILL.md loader
├── commands/             /slash commands
├── mcp/                  stdio + streamable-HTTP MCP clients
├── rag/                  embeddings-based semantic index
├── plugins/              plugin installer + registry
├── autopr/               `claw pr` orchestrator
├── self-review/          `/review` skill
├── notifications/        desktop notifications
├── eval/                 evals harness
├── web/                  `claw dashboard` HTTP server
└── ui/                   tui/ (ink) + repl.ts (readline)

packages/openai-claw-verify/   audit-side verifier (separately published)
├── src/leaf.ts                canonical JSON, sha256
├── src/merkle.ts              deterministic binary Merkle tree
├── src/verify.ts              signature + Merkle + anchor checks
└── src/types.ts               Attestation, AnchorProof, VerifyReport
```

---

## Roadmap

| Version | Theme | Highlights |
|---|---|---|
| 0.5.0 | Auditor Experience | `claw audit verify`, `claw identity`, reproducible demo fixtures |
| 0.6.0 | MCP Attestation | per-MCP-tool provenance (`mcp_attach`, `mcp_tool_offered`, `mcpProvenance`) signed into the Merkle tree; strict-mode tool schemas + dispatch-layer arg validation |
| 0.7.x | Hardening | stricter command approvals, project trust, dashboard on localhost only |
| 0.8.0 | Current models | Responses API with reasoning across tool calls, GPT-6 defaults, trust and approval fixes, audits that accept every honest session |
| 0.9.0 | Trust and file access | project trust follows content, file tools ask before leaving the project, permission prompt fixes |
| 0.10.0 | Instructions and secrets | project instructions need approval, secret files ask before being read and stay out of searches |
| 0.11.0 | Full transcript audit | the audit covers tool output, message order and the system prompt; messages from slash commands are signed |
| 0.11.1 | Trust fix | hooks of a project you did not trust no longer run in the interactive modes |
| 0.12.0 | Trusted scripts | trust covers the scripts that hooks and MCP servers run; both run in the project folder |
| 0.13.0 | Hooks hold | subagents obey your hooks; a project hook whose code changed does not run until you review it; guard hooks that cannot finish block |
| 0.14.0 | Secrets stay out | commands no longer get claw's API keys; `--sandbox` hides credentials and other projects from them (Linux) |
| 0.15.0 | Long tasks | brief connection losses no longer end a task; runaway and silent replies are stopped and repeated; edits apply in order; 200 turns instead of 50 |
| 0.16.0 | No surprises | a cost limit that counts every model call; claw names the existing tests a run changed; compaction keeps which commands were run |
| 0.17.0 | Evidence | claw sends the model back once to existing tests it changed (on one task: 0 of 30 runs broke a test with it, 7 of 30 without); subagent results carry a record claw made itself and can be handed on by id; slow connections get more time |
| 0.17.1 | Fixes | a broken folder name from the model no longer ends the program; `claw -p` exits with 1 when the answer was cut off |
| **0.18.0** | Same mistake | when claw fixes a bug, it also looks for the same mistake elsewhere in the project, and leaves code alone that only looks similar |
| next | Automation | auto-anchor batching, anchor-on-save, retry queue, configurable calendars |
| later | SmartLedger Interop | GDAF envelope wrapping, ChainSimple alternate anchor, Legal Token Protocol metadata, optional BSV publication |

---

## Differences from Claude Code

- Powered by OpenAI's API, not Anthropic's — so prompt caching is OpenAI's automatic kind, helped by cache-friendly system prompts and tracked in cost accounting. Reasoning models reason between tool calls (`OPENAI_CLAW_REASONING_EFFORT`).
- Web search defaults to scraping DuckDuckGo HTML (rate-limited and fragile); set `OPENAI_CLAW_SEARCH_PROVIDER=tavily` for production use.
- Permission model is simplified — allowlist patterns support `Tool` or `Bash(prefix:*)`, but not full glob semantics.
- **Auditability is the differentiator.** Claude Code logs to disk; openai-claw signs, Merkle-hashes, and Bitcoin-anchors.

---

## Author

**Gregory J. Ward**, CTO, [SmartLedger.Technology](https://smartledger.technology)

## License

MIT — see [LICENSE](./LICENSE).
