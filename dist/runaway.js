import { deflateRawSync } from "node:zlib";
/**
 * Text that shrinks this far says nothing new. Measured with 19,856 ordinary
 * files (code, data, documents): none had such a stretch, while replies that
 * ran away were at 0.5-1.7% (one pattern) and 2% (a whole function repeated).
 */
const LIMITS = [
    { chars: 6_000, ratio: 0.025 },
    { chars: 30_000, ratio: 0.02 },
    { chars: 60_000, ratio: 0.02 },
];
const CHECK_EVERY = 2_000;
/** A reply that has begun sends its text at once; healthy ones pause for seconds. */
const MAX_PAUSE_MS = 60_000;
const stuck = () => Object.assign(new Error("the model got stuck repeating itself"), { code: "runaway_output" });
/**
 * Notices a model that only repeats itself, usually spaces, a comment or a
 * function inside an edit. It does not stop by itself: it goes on to the output
 * limit, for about ten minutes, and the whole reply is lost.
 */
export class RunawayGuard {
    tail = "";
    unchecked = 0;
    lastPiece = Date.now();
    /** Pass each piece of one message or tool call as it arrives. Throws when stuck. */
    add(piece) {
        this.lastPiece = Date.now();
        this.tail += piece;
        this.unchecked += piece.length;
        if (this.unchecked < CHECK_EVERY)
            return;
        this.unchecked = 0;
        this.tail = this.tail.slice(-LIMITS[LIMITS.length - 1].chars);
        for (const { chars, ratio } of LIMITS) {
            if (this.tail.length >= chars && deflateRawSync(this.tail.slice(-chars)).length < chars * ratio)
                throw stuck();
        }
    }
    /** The server holds some of these replies back and only shows that it is alive. */
    waiting() {
        if (Date.now() - this.lastPiece > MAX_PAUSE_MS)
            throw stuck();
    }
}
//# sourceMappingURL=runaway.js.map