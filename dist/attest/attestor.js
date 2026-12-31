import { MlDsa65Suite } from "@smartledger/crypto";
import { canonicalJSON, hashLeaf, hashPayload, merkleRoot, } from "@smartledger.technology/openai-claw-verify";
import { publicView, ATTEST_SUITE_ID } from "./identity.js";
export const ATTESTATION_FORMAT = "openai-claw.attestation.v1";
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
    id;
    leaves = [];
    seq = 0;
    startedAt = new Date().toISOString();
    toolInputs = new Map();
    constructor(id) {
        this.id = id;
    }
    record(kind, payload) {
        const leaf = {
            v: 1,
            seq: this.seq++,
            ts: new Date().toISOString(),
            kind,
            payloadHash: hashPayload(payload),
        };
        this.leaves.push(leaf);
    }
    recordCall(name, input, callId) {
        if (callId)
            this.toolInputs.set(callId, input);
        this.record("tool_call", { name, input, callId });
    }
    onAgentEvent(evt) {
        switch (evt.type) {
            case "tool_call": {
                const d = evt.data;
                this.recordCall(d.name, "sentInput" in d ? d.sentInput : d.input, d.callId);
                return true;
            }
            case "tool_result": {
                const d = evt.data;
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
                this.record("assistant_text", { content: evt.data });
                return true;
            case "compaction": {
                const d = evt.data;
                // A compaction leaf tells the verifier that messages were dropped by
                // design. A skipped one dropped nothing and must not say so.
                if (d.skipped)
                    this.record("error", { message: `compaction skipped: ${d.skipped}` });
                else
                    this.record("compaction", { content: d.summary });
                return true;
            }
            case "error":
                this.record("error", { message: String(evt.data) });
                return true;
            default:
                return false;
        }
    }
    async finalize(sessionId) {
        const leafHashes = this.leaves.map(hashLeaf);
        const root = merkleRoot(leafHashes);
        const header = {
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
    get leafCount() {
        return this.leaves.length;
    }
}
export function expectedSuiteId() {
    return ATTEST_SUITE_ID;
}
//# sourceMappingURL=attestor.js.map