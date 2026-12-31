import { MlDsa65Suite } from "@smartledger/crypto";
import { canonicalJSON, hashLeaf, hashPayload, merkleRoot, parseArguments, } from "@smartledger.technology/openai-claw-verify";
import { publicView, ATTEST_SUITE_ID } from "./identity.js";
export const ATTESTATION_FORMAT = "openai-claw.attestation.v1";
/**
 * Collects the leaves of one session and finalizes them into a signed
 * attestation. The agent calls `message()` for every message it adds to the
 * transcript, so the leaves follow the saved transcript, in its order and with
 * its exact text, and an auditor can recompute each one from session.json.
 * `onAgentEvent()` adds what the transcript does not hold, such as errors.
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
    calls = new Map();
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
    message(m, meta = {}) {
        if (m.role === "user") {
            this.record("user_prompt", { content: m.content });
        }
        else if (m.role === "assistant") {
            if (m.content)
                this.record("assistant_text", { content: m.content });
            for (const tc of m.tool_calls ?? []) {
                const input = parseArguments(tc.function.arguments);
                this.calls.set(tc.id, input);
                this.record("tool_call", { name: tc.function.name, input, callId: tc.id });
            }
        }
        else if (m.role === "tool") {
            this.record("tool_result", {
                name: m.name,
                input: this.calls.get(m.tool_call_id),
                content: m.content,
                isError: !!meta.isError,
                callId: m.tool_call_id,
            });
        }
    }
    compacted(summary) {
        this.record("compaction", { content: summary });
    }
    onAgentEvent(evt) {
        if (evt.type === "error") {
            this.record("error", { message: String(evt.data) });
            return true;
        }
        const skipped = evt.type === "compaction" && evt.data.skipped;
        if (skipped)
            this.record("error", { message: `compaction skipped: ${skipped}` });
        return !!skipped;
    }
    /** Pass the conversation as it is being saved; its exact form is signed too. */
    async finalize(sessionId, messages) {
        // Signing is asynchronous; a message that arrives meanwhile waits for the next one.
        const leaves = this.leaves.slice();
        const root = merkleRoot(leaves.map(hashLeaf));
        const header = {
            v: 1,
            format: ATTESTATION_FORMAT,
            sessionId,
            startedAt: this.startedAt,
            endedAt: new Date().toISOString(),
            leafCount: leaves.length,
            merkleRoot: root,
            // Through JSON, because an auditor hashes what the session file holds.
            ...(messages ? { transcriptHash: hashPayload(JSON.parse(JSON.stringify(messages))) } : {}),
            ...publicView(this.id),
        };
        const suite = new MlDsa65Suite();
        const message = Buffer.from(canonicalJSON(header), "utf8");
        const privateKey = Buffer.from(this.id.privateKey, "base64");
        const sig = await suite.sign(privateKey, message);
        return {
            header,
            leaves,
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