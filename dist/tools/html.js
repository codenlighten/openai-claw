import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
const CONVERT_TIMEOUT_MS = 10_000;
// Plain JavaScript in a string so the same code runs from src (tsx, vitest)
// and dist without a separate worker file to locate.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
import(workerData.module).then(({ convert }) => {
  const text = convert(workerData.html, {
    wordwrap: false,
    selectors: [
      { selector: "script", format: "skip" },
      { selector: "style", format: "skip" },
      { selector: "noscript", format: "skip" },
      { selector: "a", options: { ignoreHref: true } },
      { selector: "img", format: "skip" },
    ],
  });
  parentPort.postMessage({ text: text.slice(0, workerData.maxChars) });
}).catch((e) => parentPort.postMessage({ error: String(e && e.message || e) }));
`;
/**
 * HTML to plain text in a worker that can be stopped.
 *
 * Deeply nested markup takes the parser quadratic time (domutils advisories,
 * no fixed html-to-text release yet). On the main thread a hostile page would
 * freeze the whole session, Ctrl-C included.
 */
export function htmlToText(html, opts) {
    return new Promise((resolve, reject) => {
        if (opts.signal?.aborted)
            return reject(new Error("aborted"));
        const module = pathToFileURL(createRequire(import.meta.url).resolve("html-to-text")).href;
        const worker = new Worker(WORKER_SOURCE, {
            eval: true,
            execArgv: [],
            env: {},
            workerData: { html, module, maxChars: opts.maxChars },
            resourceLimits: { maxOldGenerationSizeMb: 512 },
        });
        let settled = false;
        const settle = (finish) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            opts.signal?.removeEventListener("abort", onAbort);
            void worker.terminate();
            finish();
        };
        const fail = (message) => settle(() => reject(new Error(message)));
        const onAbort = () => fail("aborted");
        const timer = setTimeout(() => fail("the page's HTML is too complex to convert to text"), opts.timeoutMs ?? CONVERT_TIMEOUT_MS);
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        worker.on("message", (m) => m.error !== undefined ? fail(`could not convert HTML: ${m.error}`) : settle(() => resolve(m.text ?? "")));
        worker.on("error", (e) => fail(`could not convert HTML: ${e.message}`));
        worker.on("exit", () => fail("HTML converter stopped unexpectedly"));
    });
}
//# sourceMappingURL=html.js.map