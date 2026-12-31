import fs from "node:fs";
import path from "node:path";
import chalk from "chalk";
import type { ClawConfig } from "../config.js";
import type { AgentEvent, TranscriptRecorder } from "../agent.js";
import type { ChatMessage } from "../client.js";
import { Attestor } from "./attestor.js";
import { loadIdentity } from "./identity.js";

export interface SessionAttestorOptions {
  /** True when the session is being resumed (--continue or /resume). */
  resumed?: boolean;
  /** Force the attestor off regardless of identity (e.g. a future --no-attest flag). */
  disabled?: boolean;
  /** Silence the warning printed when no identity is configured. Defaults true — most
   *  runs don't have an identity, and we don't want a noisy warning on every claw call. */
  quietWhenNoIdentity?: boolean;
}

/**
 * One-stop session-level attestation wrapper. Sits between any UI surface
 * (one-shot, REPL, TUI) and the lower-level Attestor.
 *
 * Behaviour:
 * - No identity configured → all methods are no-ops, `enabled` is false. The
 *   UI never has to special-case the "attestation off" path.
 * - Identity configured but session is being resumed → emit a one-line
 *   warning and behave as no-op. The previous sidecar (if any) is preserved.
 * - Identity configured + fresh session → build one Attestor for the whole
 *   session; the same instance accumulates leaves across turns.
 *
 * `writeSidecar(sessionId)` is intended to be called from the same `finally`
 * block as `saveSession`. Each call overwrites the sidecar, so the file on
 * disk always reflects the *cumulative* attestation up to the last save.
 */
export class SessionAttestor implements TranscriptRecorder {
  private attestor: Attestor | null = null;
  /** MCP leaves to repeat when a new session starts in this process. */
  private mcp: Parameters<SessionAttestor["recordMcpServers"]> | null = null;
  status: "active" | "no-identity" | "resumed" | "disabled";

  constructor(private config: ClawConfig, opts: SessionAttestorOptions = {}) {
    if (opts.disabled) {
      this.status = "disabled";
      return;
    }
    const id = loadIdentity(config);
    if (!id) {
      this.status = "no-identity";
      if (!opts.quietWhenNoIdentity) {
        // Off by default; surfaced only if the caller asked for it.
        console.error(
          chalk.dim("[attest] no attestor identity — run `claw attest init` to start signing sessions")
        );
      }
      return;
    }
    if (opts.resumed) {
      this.status = "resumed";
      console.error(
        chalk.yellow(
          "[attest] not attesting a resumed session — existing sidecar (if any) is preserved. Use a fresh session to start a new attestation."
        )
      );
      return;
    }
    this.attestor = new Attestor(id);
    this.status = "active";
  }

  get enabled(): boolean {
    return this.status === "active";
  }

  get leafCount(): number {
    return this.attestor?.leafCount ?? 0;
  }

  message(m: ChatMessage, meta?: { isError?: boolean }): void {
    this.attestor?.message(m, meta);
  }

  compacted(summary: string): void {
    this.attestor?.compacted(summary);
  }

  /** The conversation was emptied: sign what follows as a new session. */
  restart(): void {
    const id = this.status === "disabled" ? null : loadIdentity(this.config);
    if (!id) return;
    this.attestor = new Attestor(id);
    this.status = "active";
    if (this.mcp) this.recordMcpServers(...this.mcp);
  }

  /** Another session was loaded: its history was not observed here, so don't sign it. */
  stop(): void {
    if (this.status !== "active") return;
    this.attestor = null;
    this.status = "resumed";
  }

  onAgentEvent(evt: AgentEvent): void {
    this.attestor?.onAgentEvent(evt);
  }

  /**
   * Emit MCP-attach / tool-offer / per-server-consent leaves for every
   * currently-connected server. Call once at session start, before the
   * agent begins running, so any subsequent mcp__-prefixed tool_call
   * leaves have the provenance triple in front of them.
   *
   * Consent is recorded per server from where it was declared: a
   * project-level server is covered by the project trust gate, a user-level
   * one by the user's own settings file. Recording the project verdict
   * against a user-level server (as this did before) mislabels it as
   * unconsented when the project simply wasn't trusted.
   */
  recordMcpServers(
    servers: Array<{
      name: string;
      fingerprint: import("../mcp/fingerprint.js").McpFingerprint;
      toolOfferings: import("../mcp/index.js").McpToolOffering[];
      scope?: import("../mcp/index.js").McpScope;
    }>,
    trustedByProject = true
  ): void {
    this.mcp = [servers, trustedByProject];
    if (!this.attestor) return;
    for (const s of servers) {
      this.attestor.record("mcp_attach", {
        server: s.name,
        transport: s.fingerprint.transport,
        endpoint: s.fingerprint.endpoint,
        binarySha256: s.fingerprint.binarySha256 ?? null,
        args: s.fingerprint.args ?? null,
        envNames: s.fingerprint.envNames ?? null,
        serverVersion: s.fingerprint.serverVersion ?? null,
        fingerprintId: s.fingerprint.fingerprintId,
      });
      for (const t of s.toolOfferings) {
        this.attestor.record("mcp_tool_offered", {
          server: s.name,
          serverFingerprintId: s.fingerprint.fingerprintId,
          tool: t.toolName,
          schemaSha256: t.schemaSha256,
          descriptionSha256: t.descriptionSha256,
        });
      }
      const projectScoped = s.scope !== "user";
      this.attestor.record("permission_decision", {
        kind: "mcp",
        server: s.name,
        serverFingerprintId: s.fingerprint.fingerprintId,
        consent: projectScoped ? (trustedByProject ? "yes" : "no") : "yes",
        scope: projectScoped ? "project-trust" : "user-settings",
      });
    }
  }

  /**
   * Write `<sessionId>.attest.json` next to `<sessionId>.json`. Returns the
   * file path on success, or null when no sidecar was written (because the
   * attestor isn't active or finalization failed).
   */
  async writeSidecar(sessionId: string, messages: ChatMessage[]): Promise<string | null> {
    if (!this.attestor) return null;
    try {
      const attestation = await this.attestor.finalize(sessionId, messages);
      const sidecar = path.join(this.config.projectDir, "sessions", `${sessionId}.attest.json`);
      fs.writeFileSync(sidecar, JSON.stringify(attestation, null, 2));
      return sidecar;
    } catch (e: any) {
      console.error(chalk.yellow(`[attest] could not write attestation: ${e?.message ?? e}`));
      return null;
    }
  }
}
