import { MlDsa65Suite } from "@smartledger/crypto";
import {
  canonicalJSON,
  hashLeaf,
  hashPayload,
  merkleRoot,
  type Leaf,
  type LeafKind,
  type Attestation,
  type AttestationHeader,
} from "@smartledger.technology/openai-claw-verify";
import type { AgentEvent } from "../agent.js";
import { type AttestorIdentity, publicView, ATTEST_SUITE_ID } from "./identity.js";

export const ATTESTATION_FORMAT = "openai-claw.attestation.v1" as const;
export type { Attestation, AttestationHeader, Leaf, LeafKind };

/**
 * Collects leaf events for one session and finalizes them into a signed
 * attestation. Designed to be fed both the user's input messages (call
 * `record()` manually) and the AgentEventHandler stream (call `onAgentEvent()`).
 *
 * Not all agent events become leaves — only the ones a verifier cares about
 * (user/assistant text boundaries, tool calls, tool results, permission
 * decisions, compaction events, errors). Streaming `text_delta` is ignored;
 * the final `text` event captures the assistant's reply.
 *
 * Primitives (canonical JSON, leaf hashing, Merkle root) are imported from
 * `@smartledger.technology/openai-claw-verify` so claw and any third-party
 * auditor compute byte-identical hashes from the same data.
 */
export class Attestor {
  private leaves: Leaf[] = [];
  private seq = 0;
  private startedAt = new Date().toISOString();
  private toolInputs = new Map<string, unknown>();

  constructor(private id: AttestorIdentity) {}

  record(kind: LeafKind, payload: unknown): void {
    const leaf: Leaf = {
      v: 1,
      seq: this.seq++,
      ts: new Date().toISOString(),
      kind,
      payloadHash: hashPayload(payload),
    };
    this.leaves.push(leaf);
  }

  private recordCall(name: string, input: unknown, callId?: string): void {
    if (callId) this.toolInputs.set(callId, input);
    this.record("tool_call", { name, input, callId });
  }

  onAgentEvent(evt: AgentEvent): boolean {
    switch (evt.type) {
      case "tool_call": {
        const d = evt.data as { name: string; input: unknown; callId?: string; sentInput?: unknown };
        this.recordCall(d.name, "sentInput" in d ? d.sentInput : d.input, d.callId);
        return true;
      }
      case "tool_result": {
        const d = evt.data as { name: string; content: string; isError?: boolean; callId?: string; sentInput?: unknown };
        // A call refused before it ran has no tool_call event, but the
        // transcript holds it, so it needs its leaf.
        if (d.callId && "sentInput" in d && !this.toolInputs.has(d.callId)) {
          this.recordCall(d.name, d.sentInput, d.callId);
        }
        const input = d.callId ? this.toolInputs.get(d.callId) : undefined;
        this.record("tool_result", {
          name: d.name,
          input,
          content: d.content,
          isError: !!d.isError,
          callId: d.callId,
        });
        return true;
      }
      case "text":
        this.record("assistant_text", { content: evt.data as string });
        return true;
      case "compaction": {
        const d = evt.data as { summary?: string; skipped?: string };
        // A compaction leaf tells the verifier that messages were dropped by
        // design. A skipped one dropped nothing and must not say so.
        if (d.skipped) this.record("error", { message: `compaction skipped: ${d.skipped}` });
        else this.record("compaction", { content: d.summary });
        return true;
      }
      case "error":
        this.record("error", { message: String(evt.data) });
        return true;
      default:
        return false;
    }
  }

  async finalize(sessionId: string): Promise<Attestation> {
    const leafHashes = this.leaves.map(hashLeaf);
    const root = merkleRoot(leafHashes);
    const header: AttestationHeader = {
      v: 1,
      format: ATTESTATION_FORMAT,
      sessionId,
      startedAt: this.startedAt,
      endedAt: new Date().toISOString(),
      leafCount: this.leaves.length,
      merkleRoot: root,
      ...publicView(this.id),
    };
    const suite = new MlDsa65Suite();
    const message = Buffer.from(canonicalJSON(header), "utf8");
    const privateKey = Buffer.from(this.id.privateKey, "base64");
    const sig = await suite.sign(privateKey, message);
    return {
      header,
      leaves: this.leaves.slice(),
      signature: Buffer.from(sig).toString("base64"),
    };
  }

  get leafCount(): number {
    return this.leaves.length;
  }
}

export function expectedSuiteId(): string {
  return ATTEST_SUITE_ID;
}
