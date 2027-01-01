import { RunawayGuard } from "./runaway.js";
/**
 * Conversation → Responses API input.
 *
 * An assistant turn this model produced is replayed item for item, because the
 * API needs its reasoning back next to the tool calls it led to. After a model
 * switch the same items go without the reasoning. A turn with no items (older
 * session, Chat Completions, cut off) is rebuilt from its text and tool calls.
 */
export function toResponsesInput(messages, model) {
    const input = [];
    for (const m of messages) {
        if (m.role === "tool") {
            input.push({ type: "function_call_output", call_id: m.tool_call_id ?? "", output: textOf(m.content) });
        }
        else if (m.role === "assistant") {
            if (m.replay && replayMatches(m)) {
                const items = m.replay.items;
                input.push(...(m.replay.model === model ? items : withoutReasoning(items, model)));
                continue;
            }
            const text = textOf(m.content);
            if (text)
                input.push({ role: "assistant", content: text });
            for (const tc of m.tool_calls ?? []) {
                input.push({
                    type: "function_call",
                    call_id: tc.id,
                    name: tc.function.name,
                    arguments: tc.function.arguments || "{}",
                });
            }
        }
        else {
            input.push({ role: m.role, content: Array.isArray(m.content) ? m.content.map(toInputPart) : (m.content ?? "") });
        }
    }
    return input;
}
/** The visible message is the record; if it was edited, the raw items are stale. */
function replayMatches(m) {
    const { content, tool_calls } = visibleParts(m.replay.items);
    return content === (m.content || null) && JSON.stringify(tool_calls) === JSON.stringify(m.tool_calls ?? []);
}
/**
 * Item ids are left out: the API pairs a call's id with the reasoning item
 * that preceded it. `phase` marks preambles apart from final answers.
 */
function withoutReasoning(items, model) {
    const out = [];
    for (const item of items) {
        if (item.type === "message") {
            const phase = item.phase && isReasoningModel(model) ? { phase: item.phase } : {};
            out.push({ role: "assistant", content: messageText(item), ...phase });
        }
        else if (item.type === "function_call") {
            out.push({ type: "function_call", call_id: item.call_id, name: item.name, arguments: item.arguments || "{}" });
        }
    }
    return out;
}
function messageText(item) {
    return item.content.map((c) => (c.type === "output_text" ? c.text : c.refusal)).join("");
}
function visibleParts(items) {
    const texts = [];
    const tool_calls = [];
    for (const item of items) {
        if (item.type === "message") {
            const text = messageText(item);
            if (text)
                texts.push(text);
        }
        else if (item.type === "function_call") {
            tool_calls.push({ id: item.call_id, type: "function", function: { name: item.name, arguments: item.arguments } });
        }
    }
    return { content: texts.join("\n\n") || null, tool_calls };
}
/** Models that accept `reasoning.effort`; others reject the request. */
export function isReasoningModel(model) {
    return /^(gpt-[5-9]|o\d)/.test(model);
}
function toInputPart(p) {
    return p.type === "text"
        ? { type: "input_text", text: p.text }
        : { type: "input_image", image_url: p.image_url.url, detail: p.image_url.detail ?? "auto" };
}
function textOf(content) {
    if (typeof content === "string")
        return content;
    if (!content)
        return "";
    return content.map((p) => (p.type === "text" ? p.text : "[image]")).join("\n");
}
/** A finished response → the shape the agent loop works with. */
export function fromResponse(response, model) {
    if (response.status === "failed" || response.error) {
        const e = new Error(response.error?.message ?? "the model failed to produce a response");
        e.code = response.error?.code;
        throw e;
    }
    const items = response.output ?? [];
    const incomplete = response.status === "incomplete";
    const { content, tool_calls } = visibleParts(items);
    // Only a cut-off turn may lose calls. A finished one with bad arguments keeps
    // them: the agent answers with the parse error and the model can try again.
    const toolCalls = incomplete ? tool_calls.filter((c) => isJson(c.function.arguments)) : tool_calls;
    const reason = response.incomplete_details?.reason;
    const usage = response.usage;
    return {
        content,
        tool_calls: toolCalls,
        finish_reason: incomplete
            ? reason === "max_output_tokens"
                ? "length"
                : (reason ?? "incomplete")
            : toolCalls.length > 0
                ? "tool_calls"
                : "stop",
        usage: usage
            ? {
                prompt_tokens: usage.input_tokens,
                completion_tokens: usage.output_tokens,
                total_tokens: usage.total_tokens,
                cached_tokens: usage.input_tokens_details?.cached_tokens ?? 0,
            }
            : undefined,
        // A cut-off turn can end in reasoning or half a call; its text and whole
        // calls are enough.
        replay: incomplete || items.length === 0 ? undefined : { model, items },
    };
}
function isJson(s) {
    try {
        JSON.parse(s);
        return true;
    }
    catch {
        return false;
    }
}
/** Forward text as it arrives; return the final response. */
export async function readResponseStream(stream, onDelta) {
    let current = -1; // output index of the message being streamed
    let guard; // for the message or tool call being sent
    for await (const event of stream) {
        // Sent every few seconds; the SDK's types do not know it.
        if (event.type === "keepalive")
            guard?.waiting();
        switch (event.type) {
            case "response.output_item.added":
                guard = event.item.type === "reasoning" ? undefined : new RunawayGuard();
                break;
            case "response.output_item.done":
                guard = undefined;
                break;
            case "response.function_call_arguments.delta":
                guard?.add(event.delta);
                break;
            case "response.output_text.delta":
            case "response.refusal.delta":
                if (!event.delta)
                    break;
                // The blank line visibleParts puts between two messages.
                if (current !== -1 && event.output_index !== current)
                    onDelta?.("\n\n");
                current = event.output_index;
                onDelta?.(event.delta);
                guard?.add(event.delta);
                break;
            case "response.completed":
            case "response.incomplete":
            case "response.failed":
                return event.response;
            case "error": {
                const e = new Error(event.message);
                e.code = event.code;
                throw e;
            }
        }
    }
    // Treating a dropped connection as an answer would pass off half a reply,
    // or a missing tool call, as the whole turn.
    const e = new Error("the connection closed before the response finished");
    e.code = "ECONNRESET";
    throw e;
}
//# sourceMappingURL=responses.js.map