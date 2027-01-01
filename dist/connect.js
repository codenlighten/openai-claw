import net from "node:net";
/**
 * Node tries a host's addresses one after another and gives each 250 ms. On a
 * slow moment every attempt is given up, and without IPv6 the last one fails at
 * once: "ETIMEDOUT" after 0.3 seconds, for a server that would have answered.
 */
const ATTEMPT_MS = 3_000;
if (net.getDefaultAutoSelectFamilyAttemptTimeout() < ATTEMPT_MS)
    net.setDefaultAutoSelectFamilyAttemptTimeout(ATTEMPT_MS);
const NO_CONNECTION = /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENETDOWN|UND_ERR_CONNECT_TIMEOUT)$|CERT/;
/** Whether a request failed before there was a connection to send it on. */
export function neverConnected(e) {
    for (let depth = 0; e && depth < 5; depth++, e = e.cause) {
        if (e.syscall === "connect" || e.syscall === "getaddrinfo")
            return true;
        if (typeof e.code === "string" && NO_CONNECTION.test(e.code))
            return true;
        // One error per address that was tried.
        if (Array.isArray(e.errors) && e.errors.length > 0 && e.errors.every((x) => x?.syscall === "connect"))
            return true;
    }
    return false;
}
//# sourceMappingURL=connect.js.map