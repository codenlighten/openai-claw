import OpenAI from "openai";
import { RunawayGuard } from "./runaway.js";
import { checkCostLimit, recordEstimate } from "./cost.js";
import { fromResponse, isReasoningModel, readResponseStream, toResponsesInput } from "./responses.js";
export function resolveModel(config, role = "default") {
    // `model` is what --model, OPENAI_CLAW_MODEL and /model set, so it is the
    // default role. A `models.default` entry used to shadow all three.
    if (role === "default")
        return config.model;
    return config.models?.[role] ?? config.model;
}
/**
 * Convert a tool's JSON schema into an OpenAI strict-mode-compatible shape:
 *  - every property listed in `required` (optional fields become nullable)
 *  - `additionalProperties: false` on every object
 *  - recurses into nested objects and array items
 *
 * Strict mode prevents the entire class of "missing required field" crashes
 * that would otherwise blow up inside tool internals (path.resolve(undefined),
 * undefined.replace(...), etc).
 */
export function makeStrictSchema(schema) {
    if (!schema || typeof schema !== "object")
        return schema;
    const out = Array.isArray(schema) ? [...schema] : { ...schema };
    if (out.type === "object" && out.properties && typeof out.properties === "object") {
        const props = out.properties;
        const existingRequired = new Set(Array.isArray(out.required) ? out.required : []);
        const newProps = {};
        const allKeys = [];
        for (const [key, prop] of Object.entries(props)) {
            let recursed = makeStrictSchema(prop);
            if (!existingRequired.has(key)) {
                recursed = makeNullable(recursed);
            }
            newProps[key] = recursed;
            allKeys.push(key);
        }
        out.properties = newProps;
        out.required = allKeys;
        out.additionalProperties = false;
    }
    if (out.type === "array" && out.items) {
        out.items = makeStrictSchema(out.items);
    }
    return out;
}
function makeNullable(schema) {
    if (!schema || typeof schema !== "object")
        return schema;
    const out = { ...schema };
    const t = out.type;
    if (typeof t === "string" && t !== "null") {
        out.type = [t, "null"];
    }
    else if (Array.isArray(t) && !t.includes("null")) {
        out.type = [...t, "null"];
    }
    // If the field has an enum, the model can still pick null when omitting —
    // adding null to the enum keeps strict-mode validation happy.
    if (Array.isArray(out.enum) && !out.enum.includes(null)) {
        out.enum = [...out.enum, null];
    }
    return out;
}
/**
 * These accept function tools on Chat Completions only with reasoning off
 * (developers.openai.com/api/docs/models/gpt-6-luna; seen live). Compatible
 * servers with other model names never see the parameter.
 */
export function needsReasoningOff(model) {
    return /^gpt-(5\.6-(luna|sol|terra)|6-(luna|sol)|6\.1-terra)(-|$)/.test(model);
}
/**
 * Which API to speak. OpenAI's own endpoint gets the Responses API, where its
 * current models can reason and use tools together. Everything else (Azure,
 * vLLM, OpenRouter, …) gets Chat Completions, which they all implement.
 */
export function usesResponsesApi(config) {
    if (config.api === "responses")
        return true;
    if (config.api === "chat")
        return false;
    if (!config.baseURL)
        return true;
    try {
        return new URL(config.baseURL).hostname === "api.openai.com";
    }
    catch {
        return false;
    }
}
export class FriendlyApiError extends Error {
    retryable;
    constructor(message, retryable) {
        super(message);
        this.retryable = retryable;
        this.name = "FriendlyApiError";
    }
}
/** Connection failures that may pass. Others, like an expired certificate, do not. */
const TRANSIENT = /^(ECONNRESET|ECONNREFUSED|ECONNABORTED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH|ENETDOWN|UND_ERR_(SOCKET|\w+_TIMEOUT))$/;
function classifyError(e) {
    const status = e?.status ?? e?.response?.status;
    const code = e?.code;
    const msg = e?.message ?? String(e);
    if (status === 401) {
        return new FriendlyApiError("OpenAI rejected the API key (401). Check OPENAI_API_KEY in your .env or environment.", false);
    }
    if (status === 404) {
        return new FriendlyApiError(`Model not found (404): ${msg}\nIf the model was retired, choose another with --model, OPENAI_CLAW_MODEL or "model" in settings.json.`, false);
    }
    if (status === 429) {
        return new FriendlyApiError(`Rate limited (429). ${msg}`, true);
    }
    if (status === 400) {
        return new FriendlyApiError(`Bad request (400): ${msg}`, false);
    }
    if (status === 403) {
        return new FriendlyApiError(`Forbidden (403). Your account may not have access to this model: ${msg}`, false);
    }
    if (status && status >= 500) {
        return new FriendlyApiError(`OpenAI server error (${status}). ${msg}`, true);
    }
    // Failures reported inside a response carry a code and no HTTP status.
    if (code === "runaway_output")
        return new FriendlyApiError(`The reply was stopped: ${msg}.`, true);
    if (code === "server_error" || code === "rate_limit_exceeded") {
        return new FriendlyApiError(`OpenAI error (${code}). ${msg}`, true);
    }
    if (e?.name === "AbortError" || e instanceof OpenAI.APIUserAbortError || msg.includes("aborted")) {
        return new FriendlyApiError("Request aborted.", false);
    }
    // The SDK reports a lost connection as "Connection error." and keeps the code
    // in the cause; one lost while reading has only a message. A long task must
    // not end because the network was away for a moment.
    const cause = [code, e?.cause?.code, e?.cause?.cause?.code].find((c) => typeof c === "string");
    if (cause ? TRANSIENT.test(cause) : e instanceof OpenAI.APIConnectionError || /^(terminated|premature close|fetch failed)$/i.test(msg)) {
        return new FriendlyApiError(`Network error (${cause ?? msg}). Check your connection.`, true);
    }
    // A bad certificate, say: waiting does not help, and the code says what it is.
    if (cause && e instanceof OpenAI.APIConnectionError)
        return new FriendlyApiError(`${msg} (${cause})`, false);
    return new FriendlyApiError(msg, false);
}
// A reply can stop arriving without the connection closing, and then nothing
// would ever end the wait. OpenAI sends an event about every 5 seconds even
// while a model reasons (measured up to 16,000 reasoning tokens). Another
// server may be silent for as long as it reads the prompt.
const silenceLimit = (config) => (config.baseURL ? 600_000 : 90_000);
/** The stream, ending with an error when nothing arrives for `ms`. */
export async function* withSilenceLimit(stream, ms) {
    const it = stream[Symbol.asyncIterator]();
    let stalled = false;
    try {
        while (true) {
            let timer;
            const silence = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    stalled = true;
                    reject(Object.assign(new Error("the reply stopped arriving"), { code: "ETIMEDOUT" }));
                }, ms);
            });
            const next = it.next();
            next.catch(() => { }); // it also fails once the request is aborted below
            const r = await Promise.race([next, silence]).finally(() => clearTimeout(timer));
            if (r.done)
                return;
            yield r.value;
        }
    }
    finally {
        stream.controller?.abort();
        // Waiting for a stalled iterator to close would hang all over again.
        if (!stalled)
            await it.return?.();
    }
}
/** No connection was made. Being offline must not use up a cost limit. */
const NEVER_SENT = /^(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENETDOWN|UND_ERR_CONNECT_TIMEOUT)$|CERT/;
/** Counts the text that arrives, hidden reasoning excepted. */
async function* countChars(stream, into) {
    for await (const event of stream) {
        const delta = event.delta;
        if (typeof delta === "string")
            into.chars += delta.length;
        yield event;
    }
}
/** No new attempt after this long: each may have waited for its own limit. */
const MAX_RETRYING_MS = 600_000;
async function withRetry(fn, opts = {}) {
    // Waits about 25 seconds in all, besides the SDK's own two quick retries.
    const maxAttempts = opts.maxAttempts ?? 6;
    const baseDelay = opts.baseDelayMs ?? 750;
    const start = Date.now();
    let lastErr;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            return await fn();
        }
        catch (e) {
            const friendly = e instanceof FriendlyApiError ? e : classifyError(e);
            lastErr = friendly;
            if (!friendly.retryable || attempt === maxAttempts || Date.now() - start > MAX_RETRYING_MS)
                throw friendly;
            const jitter = Math.random() * 200;
            const delay = baseDelay * Math.pow(2, attempt - 1) + jitter;
            await new Promise((r) => {
                if (opts.signal?.aborted)
                    return r();
                const timer = setTimeout(done, delay);
                function done() {
                    clearTimeout(timer);
                    opts.signal?.removeEventListener("abort", done);
                    r();
                }
                opts.signal?.addEventListener("abort", done);
            });
            if (opts.signal?.aborted)
                throw new FriendlyApiError("Request aborted.", false);
        }
    }
    throw lastErr ?? new FriendlyApiError("unknown error", false);
}
export class OpenAIClient {
    config;
    client;
    constructor(config) {
        this.config = config;
        this.client = new OpenAI({
            apiKey: config.apiKey,
            baseURL: config.baseURL,
        });
    }
    async complete(messages, tools, opts = {}) {
        // Strict-mode tool calls eliminate the "model emits a Read with no
        // file_path" failure class server-side. Opt-out via OPENAI_CLAW_STRICT_TOOLS=0.
        const strictTools = process.env.OPENAI_CLAW_STRICT_TOOLS !== "0";
        const toolDefs = tools.map((t) => ({
            type: "function",
            function: {
                name: t.name,
                description: t.description,
                parameters: strictTools ? makeStrictSchema(t.parameters) : t.parameters,
                ...(strictTools ? { strict: true } : {}),
            },
        }));
        const model = opts.model ?? resolveModel(this.config, opts.modelRole);
        if (usesResponsesApi(this.config))
            return this.completeResponses(model, messages, toolDefs, opts);
        const body = {
            model,
            messages: messages.map(({ replay: _replay, ...m }) => m),
            tools: toolDefs.length > 0 ? toolDefs : undefined,
            tool_choice: toolDefs.length > 0 ? "auto" : undefined,
        };
        if (toolDefs.length > 0 && needsReasoningOff(model))
            body.reasoning_effort = "none";
        if (this.config.temperature !== undefined)
            body.temperature = this.config.temperature;
        if (this.config.maxTokens !== undefined)
            body.max_completion_tokens = this.config.maxTokens;
        if (process.env.CLAW_DEBUG_REQUESTS) {
            const sample = body.messages.map((m) => ({
                role: m.role,
                content: typeof m.content === "string"
                    ? m.content.slice(0, 80)
                    : Array.isArray(m.content)
                        ? m.content.map((p) => p.type === "image_url" ? "[image]" : (p.text ?? "").slice(0, 80))
                        : null,
                tool_calls: m.tool_calls?.map((t) => t.function?.name),
            }));
            console.error("[claw-debug] messages:", JSON.stringify(sample, null, 2));
        }
        if (opts.stream) {
            return this.completeStreaming(body, opts);
        }
        const response = await withRetry(() => {
            checkCostLimit(this.config, model);
            return this.counted(body, () => this.client.chat.completions.create(body, { signal: opts.abortSignal }));
        }, { signal: opts.abortSignal });
        const choice = response.choices[0];
        return {
            content: choice.message.content ?? null,
            tool_calls: (choice.message.tool_calls ?? []),
            finish_reason: choice.finish_reason ?? "stop",
            usage: response.usage
                ? {
                    prompt_tokens: response.usage.prompt_tokens,
                    completion_tokens: response.usage.completion_tokens,
                    total_tokens: response.usage.total_tokens,
                    cached_tokens: response.usage.prompt_tokens_details?.cached_tokens ?? 0,
                }
                : undefined,
        };
    }
    /** A request that was sent and never answered may still be billed. */
    async counted(body, send) {
        try {
            return await send();
        }
        catch (e) {
            const code = [e?.code, e?.cause?.code, e?.cause?.cause?.code].find((c) => typeof c === "string");
            const refused = typeof e?.status === "number" || (code !== undefined && NEVER_SENT.test(code));
            if (!refused)
                recordEstimate(this.config, String(body.model), JSON.stringify(body).length, 0, "lost reply");
            throw e;
        }
    }
    async completeResponses(model, messages, toolDefs, opts) {
        const body = {
            model,
            input: toResponsesInput(messages, model),
            // Keep transcripts out of OpenAI's stored responses. Reasoning then comes
            // back encrypted and we carry it ourselves.
            store: false,
        };
        if (toolDefs.length > 0) {
            // `strict` is explicit: omitting it means "try strict" here, unlike Chat Completions.
            body.tools = toolDefs.map(({ function: f }) => ({ type: "function", ...f, strict: f.strict === true }));
            body.tool_choice = "auto";
        }
        if (this.config.temperature !== undefined)
            body.temperature = this.config.temperature;
        if (this.config.maxTokens !== undefined)
            body.max_output_tokens = this.config.maxTokens;
        if (isReasoningModel(model)) {
            body.include = ["reasoning.encrypted_content"];
            if (this.config.reasoningEffort)
                body.reasoning = { effort: this.config.reasoningEffort };
        }
        if (process.env.CLAW_DEBUG_REQUESTS) {
            const items = body.input.map((i) => i.type ?? i.role);
            console.error("[claw-debug] input items:", items.join(" "));
        }
        const request = { signal: opts.abortSignal };
        // A response can fail after HTTP 200, so reading it belongs inside the
        // retry. Once text has been shown, a retry would print it twice.
        let shown = false;
        const onDelta = (text) => {
            shown = true;
            opts.onDelta?.(text);
        };
        return withRetry(async () => {
            checkCostLimit(this.config, model);
            if (!opts.stream) {
                return fromResponse(await this.counted(body, () => this.client.responses.create({ ...body, stream: false }, request)), model);
            }
            const limit = silenceLimit(this.config);
            const stream = withSilenceLimit(await this.counted(body, () => this.client.responses.create({ ...body, stream: true }, { ...request, timeout: limit })), limit);
            const received = { chars: 0 };
            try {
                return fromResponse(await readResponseStream(countChars(stream, received), onDelta), model);
            }
            catch (e) {
                // Sent and partly answered, so it is paid for, but the count is lost.
                recordEstimate(this.config, model, JSON.stringify(body).length, received.chars, "lost reply");
                const known = classifyError(e);
                throw shown ? new FriendlyApiError(known.message, false) : known;
            }
        }, { signal: opts.abortSignal });
    }
    async completeStreaming(body, opts) {
        body.stream = true;
        body.stream_options = { include_usage: true };
        const limit = silenceLimit(this.config);
        let content = "";
        let toolCalls = new Map();
        let finishReason = "stop";
        let usage;
        await withRetry(async () => {
            checkCostLimit(this.config, body.model);
            const stream = await this.counted(body, () => this.client.chat.completions.create(body, { signal: opts.abortSignal, timeout: limit }));
            toolCalls = new Map();
            const guard = new RunawayGuard();
            try {
                for await (const chunk of withSilenceLimit(stream, limit)) {
                    const choice = chunk.choices?.[0];
                    if (!choice) {
                        if (chunk.usage) {
                            usage = {
                                prompt_tokens: chunk.usage.prompt_tokens,
                                completion_tokens: chunk.usage.completion_tokens,
                                total_tokens: chunk.usage.total_tokens,
                                cached_tokens: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
                            };
                        }
                        continue;
                    }
                    const delta = choice.delta;
                    if (delta?.content) {
                        content += delta.content;
                        opts.onDelta?.(delta.content);
                        guard.add(delta.content);
                    }
                    if (delta?.tool_calls) {
                        for (const tc of delta.tool_calls) {
                            const idx = tc.index ?? 0;
                            const existing = toolCalls.get(idx) ?? {
                                id: tc.id ?? "",
                                type: "function",
                                function: { name: "", arguments: "" },
                            };
                            if (tc.id)
                                existing.id = tc.id;
                            if (tc.function?.name)
                                existing.function.name += tc.function.name;
                            if (tc.function?.arguments) {
                                existing.function.arguments += tc.function.arguments;
                                guard.add(tc.function.arguments);
                            }
                            toolCalls.set(idx, existing);
                        }
                    }
                    if (choice.finish_reason)
                        finishReason = choice.finish_reason;
                }
            }
            catch (e) {
                const known = e instanceof FriendlyApiError ? e : classifyError(e);
                const got = content.length + [...toolCalls.values()].reduce((n, t) => n + t.function.arguments.length, 0);
                recordEstimate(this.config, body.model, JSON.stringify(body).length, got, "lost reply");
                // Once text has been shown, a retry would print it twice.
                throw content ? new FriendlyApiError(known.message, false) : known;
            }
        }, { signal: opts.abortSignal });
        // Validate assembled tool calls — discard malformed ones rather than letting
        // the agent reply "Tool not found" or crash on JSON.parse downstream.
        const validTools = [];
        for (const tc of toolCalls.values()) {
            if (!tc.function.name)
                continue;
            if (tc.function.arguments) {
                try {
                    JSON.parse(tc.function.arguments);
                }
                catch {
                    continue;
                }
            }
            validTools.push(tc);
        }
        return {
            content: content || null,
            tool_calls: validTools,
            finish_reason: finishReason,
            usage,
        };
    }
}
//# sourceMappingURL=client.js.map