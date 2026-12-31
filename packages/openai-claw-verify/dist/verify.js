import { MlDsa65Suite } from "@smartledger/crypto";
import { canonicalJSON, hashLeaf, hashPayload, sha256Hex } from "./leaf.js";
import { merkleRoot } from "./merkle.js";
const SUPPORTED_FORMATS = new Set(["openai-claw.attestation.v1"]);
const SUPPORTED_SUITES = new Set(["ml-dsa-65"]);
/**
 * Verifier for openai-claw attestation sidecars.
 *
 *   1. Header format and suite must be supported (strict mode only).
 *   2. Leaves are sequenced 0..N-1.
 *   3. Recomputed Merkle root from `attestation.leaves` matches `header.merkleRoot`.
 *   4. The signature verifies under the embedded public key over
 *      canonical-JSON(header).
 *   5. If `sessionMessages` is supplied, it must match the leaves. With
 *      `header.transcriptHash` that means the whole conversation as saved. Older sidecars signed tool output untruncated, which
 *      the session file does not hold, so for them prompts, replies and calls
 *      are compared by content and count only.
 */
export async function verifyAttestation(attestation, opts = {}) {
    const reasons = [];
    const checks = {
        format: false,
        signature: false,
        merkleRoot: false,
        leafContinuity: false,
    };
    if (!SUPPORTED_FORMATS.has(attestation.header.format)) {
        reasons.push(`unsupported format: ${attestation.header.format}`);
    }
    else {
        checks.format = true;
    }
    if (opts.strict && !SUPPORTED_SUITES.has(attestation.header.suiteId)) {
        reasons.push(`unsupported suite: ${attestation.header.suiteId}`);
    }
    let continuous = attestation.leaves.length === attestation.header.leafCount;
    for (let i = 0; i < attestation.leaves.length; i++) {
        if (attestation.leaves[i].seq !== i) {
            continuous = false;
            break;
        }
    }
    checks.leafContinuity = continuous;
    if (!continuous)
        reasons.push("leaf sequence is not 0..N-1");
    const root = merkleRoot(attestation.leaves.map(hashLeaf));
    checks.merkleRoot = root === attestation.header.merkleRoot;
    if (!checks.merkleRoot) {
        reasons.push(`merkle root mismatch: got ${root}, header ${attestation.header.merkleRoot}`);
    }
    try {
        const suite = new MlDsa65Suite();
        const pub = Buffer.from(attestation.header.publicKey, "base64");
        const sig = Buffer.from(attestation.signature, "base64");
        const message = Buffer.from(canonicalJSON(attestation.header), "utf8");
        checks.signature = await suite.verify(pub, message, sig);
        if (!checks.signature)
            reasons.push("signature did not verify");
    }
    catch (e) {
        reasons.push(`signature verification threw: ${e?.message ?? e}`);
    }
    let transcriptCoverage;
    if (opts.sessionMessages) {
        const { transcriptHash } = attestation.header;
        const full = transcriptHash !== undefined;
        const alignment = full
            ? checkTranscript(attestation.leaves, opts.sessionMessages)
            : checkSessionAlignment(attestation.leaves, opts.sessionMessages);
        // The leaves say which message is wrong; the hash also catches what they
        // do not record, such as the system prompt or where a message was split.
        if (full && alignment.ok && hashPayload(opts.sessionMessages) !== transcriptHash) {
            alignment.ok = false;
            alignment.reasons.push("the transcript is not exactly what was signed, though its prompts, replies, calls and results match (system prompt, reasoning data or message layout was changed)");
        }
        transcriptCoverage = full ? "full" : "partial";
        checks.sessionAlignment = alignment.ok;
        if (!alignment.ok)
            reasons.push(...alignment.reasons);
    }
    // Anchor presence/digest check. We don't talk to Bitcoin here — that's
    // standard OTS tooling's job — but we do verify the anchored digest is
    // what we'd submit for THIS header.
    let anchorSummary;
    if (attestation.anchor) {
        const expected = sha256Hex(canonicalJSON(attestation.header));
        const match = expected === attestation.anchor.digest;
        checks.anchorDigest = match;
        if (!match) {
            reasons.push(`anchor digest does not match sha256(header): got ${attestation.anchor.digest}, expected ${expected}`);
        }
        anchorSummary = {
            present: true,
            type: attestation.anchor.type,
            submittedAt: attestation.anchor.submittedAt,
            acceptedBy: attestation.anchor.calendars.filter((c) => c.ok).map((c) => c.url),
        };
    }
    else {
        anchorSummary = { present: false };
    }
    // MCP provenance check. Skipped entirely when the session does not use
    // MCP-prefixed tools (which is most sessions today). When it does, we
    // require — at minimum — that every mcp__-prefixed tool_call is preceded
    // in the leaf sequence by an mcp_attach, an mcp_tool_offered, and a
    // permission_decision. We do NOT yet enforce that those leaves bind to
    // *this specific* tool call by content; that requires the session file
    // to also record MCP-attach events and is tracked for a follow-up.
    let mcpSummary;
    if (opts.sessionMessages) {
        const prov = checkMcpProvenance(attestation.leaves, opts.sessionMessages);
        if (prov.applicable) {
            checks.mcpProvenance = prov.ok;
            if (!prov.ok)
                reasons.push(...prov.reasons);
            mcpSummary = {
                serversSeen: prov.serversSeen,
                toolCallsSignedWithProvenance: prov.signed,
                toolCallsMissingProvenance: prov.missing,
                structural: true,
            };
        }
    }
    return {
        ok: reasons.length === 0,
        reasons,
        checks,
        ...(transcriptCoverage ? { transcriptCoverage } : {}),
        anchor: anchorSummary,
        mcp: mcpSummary,
    };
}
/** Leaf kinds that have a one-to-one counterpart in the session transcript. */
const ALIGNED_KINDS = ["user_prompt", "assistant_text", "tool_call", "compaction"];
const TRANSCRIPT_KINDS = new Set(["user_prompt", "assistant_text", "tool_call", "tool_result"]);
function bump(counts, kind, hash) {
    let byHash = counts.get(kind);
    if (!byHash) {
        byHash = new Map();
        counts.set(kind, byHash);
    }
    byHash.set(hash, (byHash.get(hash) ?? 0) + 1);
}
/** Tool arguments as they are hashed: parsed when they are JSON, else the raw text. */
export function parseArguments(args) {
    if (!args)
        return {};
    try {
        return JSON.parse(args);
    }
    catch {
        return args;
    }
}
/**
 * Compare the transcript with the leaves one by one, in order. A compaction
 * replaces the oldest messages with its summary and keeps the newest, so after
 * one the transcript is the last summary followed by an unbroken end of what
 * was signed, reaching back at least to that compaction.
 */
function checkTranscript(leaves, messages) {
    const fail = (reason) => ({ ok: false, reasons: [`${reason} (transcript may have been edited)`] });
    const lastCompaction = leaves.filter((l) => l.kind === "compaction").pop();
    const signed = leaves.filter((l) => TRANSCRIPT_KINDS.has(l.kind));
    // Each entry lists the hashes that would match: whether a result was an error
    // is signed but not stored in the transcript, so either is accepted.
    const found = [];
    const inputs = new Map();
    let summaryDue = !!lastCompaction;
    for (const [at, m] of messages.entries()) {
        const add = (kind, ...payloads) => found.push({ at, kind, hashes: payloads.map(hashPayload) });
        if (m.role === "system") {
            // The system prompt has no leaf; header.transcriptHash covers it.
            if (at > 0)
                return fail(`message ${at} is a second system message, which claw never writes`);
        }
        else if (m.role === "user") {
            if (summaryDue) {
                summaryDue = false;
                if (found.length > 0 || hashPayload({ content: m.content }) !== lastCompaction.payloadHash) {
                    return fail(`message ${at} is not the signed summary of the compacted conversation`);
                }
            }
            else {
                add("user_prompt", { content: m.content });
            }
        }
        else if (m.role === "assistant") {
            if (m.content)
                add("assistant_text", { content: m.content });
            for (const tc of m.tool_calls ?? []) {
                const input = parseArguments(tc.function.arguments);
                inputs.set(tc.id, input);
                add("tool_call", { name: tc.function.name, input, callId: tc.id });
            }
        }
        else if (m.role === "tool") {
            const payload = { name: m.name, input: inputs.get(m.tool_call_id), content: m.content, callId: m.tool_call_id };
            add("tool_result", { ...payload, isError: false }, { ...payload, isError: true });
        }
        else {
            return fail(`message ${at} has an unknown role`);
        }
    }
    if (summaryDue)
        return fail("the signed summary of the compacted conversation is missing");
    const afterCompaction = lastCompaction ? signed.filter((l) => l.seq > lastCompaction.seq).length : signed.length;
    if (found.length < afterCompaction) {
        return fail(`the transcript is missing ${afterCompaction - found.length} signed entr${afterCompaction - found.length === 1 ? "y" : "ies"}`);
    }
    if (found.length > signed.length) {
        return fail(`the transcript has ${found.length - signed.length} more entr${found.length - signed.length === 1 ? "y" : "ies"} than were signed`);
    }
    const expected = signed.slice(signed.length - found.length);
    const matches = (f, l) => f.kind === l.kind && f.hashes.includes(l.payloadHash);
    const bad = found.findIndex((f, i) => !matches(f, expected[i]));
    if (bad === -1)
        return { ok: true, reasons: [] };
    const moved = expected.some((l) => matches(found[bad], l));
    return fail(`message ${found[bad].at} (${found[bad].kind}) ${moved ? "is not where it was signed" : "differs from what was signed"}`);
}
/** The leaf hash of a transcript tool call. */
function callHash(tc, attested) {
    const input = parseArguments(tc.function.arguments);
    const hashOf = (i) => hashPayload({ name: tc.function.name, input: i, callId: tc.id });
    const hash = hashOf(input);
    if (attested?.has(hash))
        return hash;
    // claw up to 0.7.3 signed arguments after dropping the nulls that mean "not
    // given", so the same call may be attested in that form.
    const older = hashOf(withoutNulls(input));
    return attested?.has(older) ? older : hash;
}
function withoutNulls(v) {
    if (Array.isArray(v))
        return v.map(withoutNulls);
    if (v === null || typeof v !== "object")
        return v;
    return Object.fromEntries(Object.entries(v)
        .filter(([, x]) => x !== null)
        .map(([k, x]) => [k, withoutNulls(x)]));
}
/**
 * For sidecars from before claw 0.11, which lack leaves to compare in full:
 * compare the transcript against the attested leaves as MULTISETS, in both
 * directions.
 *
 * Counting matters: three identical "continue" prompts must be matched by three
 * leaves, not by one leaf found three times. Direction matters more: checking
 * only session -> attestation means a message DELETED from the transcript still
 * reports as aligned, which is precisely the tampering an audit trail exists to
 * catch. Message ORDER is not compared.
 */
function checkSessionAlignment(leaves, messages) {
    const reasons = [];
    const expected = new Map();
    const push = (k, h) => bump(expected, k, h);
    const attested = new Map();
    for (const l of leaves) {
        if (!attested.has(l.kind))
            attested.set(l.kind, new Set());
        attested.get(l.kind).add(l.payloadHash);
    }
    for (const m of messages) {
        if (m.role === "user" && m.content !== null && m.content !== undefined) {
            const hash = hashPayload({ content: m.content });
            // Compaction replaces old turns with a summary, sent as a user message
            // and signed in the compaction leaf.
            push(attested.get("compaction")?.has(hash) ? "compaction" : "user_prompt", hash);
        }
        if (m.role === "assistant") {
            if (m.content && typeof m.content === "string") {
                push("assistant_text", hashPayload({ content: m.content }));
            }
            for (const tc of m.tool_calls ?? []) {
                push("tool_call", callHash(tc, attested.get("tool_call")));
            }
        }
    }
    const actual = new Map();
    for (const l of leaves) {
        if (!ALIGNED_KINDS.includes(l.kind))
            continue;
        bump(actual, l.kind, l.payloadHash);
    }
    for (const kind of ALIGNED_KINDS) {
        const want = expected.get(kind) ?? new Map();
        const have = actual.get(kind) ?? new Map();
        for (const [hash, n] of want) {
            const seen = have.get(hash) ?? 0;
            if (seen < n) {
                reasons.push(`session has ${n - seen} ${kind} payload(s) the attestation does not record: ${hash.slice(0, 12)}…`);
            }
        }
    }
    // Compaction drops old messages by design, so leaves from before the last one
    // may be missing here, but only if its signed summary stands in for them.
    // Matching the newest leaves first leaves the oldest ones over.
    const lastCompaction = leaves.filter((l) => l.kind === "compaction").pop();
    const summarized = !!lastCompaction && !!expected.get("compaction")?.has(lastCompaction.payloadHash);
    const unmatched = new Map([...expected].map(([kind, counts]) => [kind, new Map(counts)]));
    for (const l of [...leaves].reverse()) {
        if (l.kind === "compaction" || !ALIGNED_KINDS.includes(l.kind))
            continue;
        const left = unmatched.get(l.kind)?.get(l.payloadHash) ?? 0;
        if (left > 0) {
            unmatched.get(l.kind).set(l.payloadHash, left - 1);
        }
        else if (!summarized || l.seq > lastCompaction.seq) {
            reasons.push(`attestation records a ${l.kind} payload missing from the session transcript: ${l.payloadHash.slice(0, 12)}… (transcript may have been edited)`);
        }
    }
    return { ok: reasons.length === 0, reasons };
}
/**
 * Detect MCP usage in the session and verify the structural provenance chain in
 * the attestation. "Structural" means kind-counting: mcp_attach,
 * mcp_tool_offered and permission_decision leaves must each exist with a `seq`
 * lower than each MCP-prefixed tool_call leaf they cover.
 *
 * What this DOES NOT prove, and callers must not imply that it does: leaves
 * carry only payload hashes, so a permission_decision recording a REFUSED
 * consent satisfies the check exactly as a granted one does, and a decision
 * about an unrelated tool counts too. Strict per-call binding needs
 * session.json to record MCP events (see whitepaper §9.8).
 */
function checkMcpProvenance(leaves, messages) {
    // Identify mcp__-prefixed tool calls via the session content, and
    // compute their tool_call leaf payload hashes (same algorithm as
    // checkSessionAlignment) so we can locate them in the leaf sequence.
    const callLeaves = new Set(leaves.filter((l) => l.kind === "tool_call").map((l) => l.payloadHash));
    const mcpToolCallHashes = new Set();
    const mcpServers = new Set();
    for (const m of messages) {
        if (m.role !== "assistant")
            continue;
        for (const tc of m.tool_calls ?? []) {
            const name = tc.function.name;
            if (!name.startsWith("mcp__"))
                continue;
            // Convention: "mcp__<server>__<tool>".
            const server = name.split("__")[1];
            if (server)
                mcpServers.add(server);
            mcpToolCallHashes.add(callHash(tc, callLeaves));
        }
    }
    if (mcpServers.size === 0) {
        return { applicable: false, ok: true, reasons: [], serversSeen: 0, signed: 0, missing: 0 };
    }
    // For each MCP-prefixed tool_call leaf, scan earlier leaves for the
    // required provenance triple (attach + offer + consent).
    let signed = 0;
    let missing = 0;
    const reasons = [];
    for (let i = 0; i < leaves.length; i++) {
        const l = leaves[i];
        if (l.kind !== "tool_call")
            continue;
        if (!mcpToolCallHashes.has(l.payloadHash))
            continue;
        const prior = leaves.slice(0, i);
        const hasAttach = prior.some((p) => p.kind === "mcp_attach");
        const hasOffer = prior.some((p) => p.kind === "mcp_tool_offered");
        const hasConsent = prior.some((p) => p.kind === "permission_decision");
        if (hasAttach && hasOffer && hasConsent) {
            signed++;
        }
        else {
            missing++;
            const lacking = [];
            if (!hasAttach)
                lacking.push("mcp_attach");
            if (!hasOffer)
                lacking.push("mcp_tool_offered");
            if (!hasConsent)
                lacking.push("permission_decision");
            reasons.push(`mcp tool_call at seq=${l.seq} lacks ${lacking.join(", ")} before it`);
        }
    }
    return {
        applicable: true,
        ok: missing === 0,
        reasons,
        serversSeen: mcpServers.size,
        signed,
        missing,
    };
}
//# sourceMappingURL=verify.js.map