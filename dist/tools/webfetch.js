import { htmlToText } from "./html.js";
import { ok, err } from "./types.js";
const CACHE_TTL_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const cache = new Map();
export const webFetchTool = {
    name: "WebFetch",
    description: "Fetch a URL and extract its content as plain text. The `prompt` argument is a question or instruction; the page text is included in the returned content so the calling model can answer it. Responses are cached per-URL for 15 minutes.",
    needsPermission: true,
    mutates: false,
    parameters: {
        type: "object",
        properties: {
            url: { type: "string", description: "Fully-qualified URL to fetch" },
            prompt: { type: "string", description: "What you're trying to learn from the page" },
        },
        required: ["url", "prompt"],
    },
    async run(input, ctx) {
        let url;
        try {
            url = new URL(input.url);
        }
        catch {
            return err(`Invalid URL: ${input.url}`);
        }
        if (url.protocol !== "http:" && url.protocol !== "https:") {
            return err(`Only http(s) URLs are supported: ${input.url}`);
        }
        const key = url.toString();
        const now = Date.now();
        const cached = cache.get(key);
        if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
            return ok(`URL: ${key}\nPrompt: ${input.prompt}\nCache: hit (age ${Math.round((now - cached.fetchedAt) / 1000)}s)\n\n--- BEGIN CONTENT ---\n${cached.content}\n--- END CONTENT ---`);
        }
        try {
            const timeout = AbortSignal.timeout(TIMEOUT_MS);
            const signal = ctx?.abortSignal ? AbortSignal.any([ctx.abortSignal, timeout]) : timeout;
            let current = url;
            let res;
            for (let hops = 0;; hops++) {
                res = await fetch(current, {
                    redirect: "manual",
                    signal,
                    headers: { "User-Agent": "openai-claw/0.1" },
                });
                const location = res.headers.get("location");
                if (![301, 302, 303, 307, 308].includes(res.status) || !location)
                    break;
                await res.body?.cancel();
                const target = new URL(location, current);
                // Permission was granted for one host. Following a redirect elsewhere
                // would let any approved site send us to localhost or cloud metadata.
                if (target.host !== url.host || !["http:", "https:"].includes(target.protocol)) {
                    return err(`${current} redirects to a different host: ${target}\nNot followed. Call WebFetch with that URL if you need it.`);
                }
                if (hops >= MAX_REDIRECTS)
                    return err(`Too many redirects for ${url}`);
                current = target;
            }
            if (!res.ok)
                return err(`HTTP ${res.status} ${res.statusText} for ${current}`);
            const { text, truncated } = await readCapped(res, MAX_BODY_BYTES);
            const stripped = (await htmlToText(text, { maxChars: 100_000, signal })) +
                (truncated ? `\n[page truncated at ${MAX_BODY_BYTES} bytes]` : "");
            cache.set(key, { content: stripped, fetchedAt: now });
            return ok(`URL: ${key}\nPrompt: ${input.prompt}\nCache: miss\n\n--- BEGIN CONTENT ---\n${stripped}\n--- END CONTENT ---`);
        }
        catch (e) {
            return err(`Fetch failed: ${e?.message ?? String(e)}`);
        }
    },
    preview: (input) => `WebFetch ${input.url}`,
};
/** Read at most `max` bytes, so a huge or endless response cannot exhaust memory. */
async function readCapped(res, max) {
    if (!res.body)
        return { text: "", truncated: false };
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    let truncated = false;
    for (;;) {
        const { done, value } = await reader.read();
        if (done)
            break;
        if (size + value.length > max) {
            chunks.push(value.subarray(0, max - size));
            truncated = true;
            await reader.cancel();
            break;
        }
        chunks.push(value);
        size += value.length;
    }
    return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}
//# sourceMappingURL=webfetch.js.map