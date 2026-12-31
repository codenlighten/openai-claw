import type { Attestation, VerifyOptions, VerifyReport } from "./types.js";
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
export declare function verifyAttestation(attestation: Attestation, opts?: VerifyOptions): Promise<VerifyReport>;
/** Tool arguments as they are hashed: parsed when they are JSON, else the raw text. */
export declare function parseArguments(args: string | undefined): unknown;
//# sourceMappingURL=verify.d.ts.map