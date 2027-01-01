import { resolveAccess } from "./access.js";
import { OpenAIClient, type ChatMessage, type ContentPart, type CompletionResult, type ToolCall } from "./client.js";
import type { Tool, ToolContext } from "./tools/types.js";
import { TestSnapshot } from "./tools/existing-tests.js";
import type { ClawConfig, ModelRole } from "./config.js";
import { buildSystemPrompt } from "./prompts/system.js";
import { compactIfNeeded, estimateTokens } from "./memory/compaction.js";
import { checkCostLimit, recordEstimate, recordUsage, spendOf, usd } from "./cost.js";
import { resolveModel } from "./client.js";

export interface AgentEvent {
  type:
    | "thinking"
    | "text_delta"
    | "text"
    | "tool_call"
    | "tool_progress"
    | "tool_result"
    | "usage"
    | "error"
    | "warning"
    | "compaction"
    | "done";
  data?: any;
}

export interface HookOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
  blocked: boolean;
}

export type HookCallback = (
  event: "PreCompact" | "SubagentStop" | "PreToolUse" | "PostToolUse",
  payload: Record<string, unknown>
) => Promise<HookOutcome[]>;

function truncateForModel(s: string, cap: number): string {
  if (s.length <= cap) return s;
  const dropped = s.length - cap;
  return s.slice(0, cap) + `\n[truncated: ${dropped} chars dropped — re-run with narrower args]`;
}

/**
 * Repair a conversation so OpenAI's strict tool-call contract is satisfied.
 *
 * OpenAI rejects any request where a tool message's `tool_call_id` does not
 * appear in the `tool_calls` of the immediately preceding assistant. The
 * contract is positional, not "valid somewhere in the history". Conversations
 * drift out of compliance via:
 *   1. A thrown hook / aborted permission prompt kills the dispatch loop
 *      between "assistant pushed" and "tool messages pushed" → orphan
 *      assistant with no responses.
 *   2. Two assistant turns get appended back-to-back with their tool messages
 *      pushed after both — so each tool ends up in the wrong slot.
 *   3. Compaction trims the message window in a way that splits a tool-call
 *      from its responses.
 *
 * All three produce the same family of 400 errors (`did not have response
 * messages` OR `not found in tool_calls of previous message`). Once stuck,
 * every retry hits the same error.
 *
 * This function rebuilds the conversation in canonical order: tool messages
 * are pulled out, then re-inserted immediately after the assistant that
 * declared their `tool_call_id`. Missing responses get a placeholder; tool
 * messages whose id doesn't match any assistant tool_call are dropped.
 *
 * Mutates `messages` in place. Returns counters for logging/tests.
 */
export function sanitizeMessages(messages: ChatMessage[]): { injected: number; dropped: number; reordered: number } {
  let injected = 0;
  let dropped = 0;
  let reordered = 0;

  // Queue tool messages by tool_call_id, and remember each one's original index
  // for reorder detection. Some providers use an id again in a later turn, so
  // each call takes the earliest response nobody has taken.
  const toolByCallId = new Map<string, ChatMessage[]>();
  const originalToolIdx = new Map<ChatMessage, number>();
  const allToolMsgs: ChatMessage[] = [];
  messages.forEach((m, i) => {
    if (m.role !== "tool") return;
    allToolMsgs.push(m);
    originalToolIdx.set(m, i);
    const id = (m as any).tool_call_id as string | undefined;
    if (id) toolByCallId.set(id, [...(toolByCallId.get(id) ?? []), m]);
  });

  // Rebuild: keep every non-tool message in order, and after each assistant
  // with tool_calls, append its tool responses in declaration order.
  const rebuilt: ChatMessage[] = [];
  const placed = new Set<ChatMessage>();
  for (const m of messages) {
    if (m.role === "tool") continue; // tool messages re-emitted below
    rebuilt.push(m);
    if (m.role === "assistant" && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      for (const tc of m.tool_calls) {
        if (!tc?.id) continue;
        const responder = toolByCallId.get(tc.id)?.shift();
        if (responder) {
          rebuilt.push(responder);
          placed.add(responder);
        } else {
          rebuilt.push({
            role: "tool",
            tool_call_id: tc.id,
            name: tc.function?.name,
            content: `(no response captured — tool dispatch did not complete; treat as no-op and retry if needed)`,
          } as ChatMessage);
          injected++;
        }
      }
    }
  }

  // dropped = tool messages no assistant tool_call was waiting for.
  dropped = allToolMsgs.filter((t) => !placed.has(t)).length;

  // reordered = tool messages that ended up at a different absolute index.
  rebuilt.forEach((m, i) => {
    if (m.role !== "tool") return;
    const old = originalToolIdx.get(m);
    if (old !== undefined && old !== i) reordered++;
  });

  if (rebuilt.length !== messages.length || injected || dropped || reordered) {
    messages.length = 0;
    messages.push(...rebuilt);
  }

  return { injected, dropped, reordered };
}

/** Told about every message as it enters the transcript, in transcript order. */
export interface TranscriptRecorder {
  message(m: ChatMessage, meta?: { isError?: boolean }): void;
  /** Older messages were replaced by this summary, sent as a user message. */
  compacted(summary: string): void;
}

/**
 * Walk a parsed tool-call input and replace `null` with `undefined` so tools
 * written against the original (non-strict) schema don't have to special-case
 * the nullable values strict mode forces the model to emit for optional fields.
 * Mutates and returns the input.
 */
export function normalizeNulls(input: any): any {
  if (input == null || typeof input !== "object") return input;
  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i++) {
      if (input[i] === null) input[i] = undefined;
      else normalizeNulls(input[i]);
    }
    return input;
  }
  for (const k of Object.keys(input)) {
    if (input[k] === null) input[k] = undefined;
    else normalizeNulls(input[k]);
  }
  return input;
}

/**
 * Validate parsed tool input against the tool's JSON schema. Catches missing
 * required fields and empty required strings BEFORE they reach the tool's run()
 * body (where they would otherwise crash inside Node internals like
 * `path.resolve(undefined)` or `undefined.replace(...)`).
 *
 * Must be called BEFORE normalizeNulls — strict-mode optional fields are sent
 * as `null` (an intentional "absent" marker), distinct from a truly missing
 * key. We treat the schema's `required` list as "key must be present"; the
 * non-nullable subset additionally must not be null or an empty string.
 *
 * Returns null on success or a directive error message the model can act on.
 */
export function validateToolInput(input: any, schema: { properties?: Record<string, any>; required?: string[] }, mayBeEmpty: string[] = []): string | null {
  const required = schema.required ?? [];
  const properties = schema.properties ?? {};
  const missing: string[] = [];
  const empty: string[] = [];
  for (const key of required) {
    if (input == null || !(key in input)) {
      missing.push(key);
      continue;
    }
    const val = input[key];
    const propType = properties[key]?.type;
    const nullable = Array.isArray(propType) && propType.includes("null");
    // For non-nullable required fields, null/undefined is "missing".
    if (!nullable && val == null) {
      missing.push(key);
      continue;
    }
    const isString = propType === "string" || (Array.isArray(propType) && propType.includes("string"));
    if (isString && typeof val === "string" && val.length === 0 && !mayBeEmpty.includes(key)) {
      empty.push(key);
    }
  }
  // Models do send these. Glob's library throws on one outside any promise, which ended the whole program.
  const zero = ["path", "file_path", "pattern"].filter((k) => typeof input?.[k] === "string" && input[k].includes("\0"));
  if (zero.length) return `Invalid arguments — ${zero.join(", ")} contains a zero character (\\u0000). Re-issue the call without it.`;
  if (missing.length === 0 && empty.length === 0) return null;
  const parts: string[] = [];
  if (missing.length) {
    parts.push(`missing required field(s): ${missing.join(", ")}`);
  }
  if (empty.length) {
    parts.push(`required field(s) must not be empty: ${empty.join(", ")}`);
  }
  return `Invalid arguments — ${parts.join("; ")}. Re-issue the call with all required fields filled in.`;
}

export type AgentEventHandler = (event: AgentEvent) => void;

/** Minimal interface the Agent needs from a model client. Lets tests inject a mock. */
export interface AgentClient {
  complete(
    messages: ChatMessage[],
    tools: Tool[],
    opts?: {
      abortSignal?: AbortSignal;
      stream?: boolean;
      onDelta?: (text: string) => void;
      modelRole?: ModelRole;
      model?: string;
    }
  ): Promise<CompletionResult>;
}

export interface AgentOptions {
  config: ClawConfig;
  tools: Tool[];
  permissionCheck: ToolContext["permissionCheck"];
  spawnSubagent?: ToolContext["spawnSubagent"];
  systemPromptExtras?: string[];
  /** Inject a custom client (mainly for tests). Defaults to a real OpenAIClient. */
  client?: AgentClient;
  /** Optional hook runner. Fires PreToolUse, PostToolUse and PreCompact; runSubagent() fires SubagentStop. */
  runHook?: HookCallback;
  /** Standing model role for every turn. Subagents use this; the default is "default". */
  modelRole?: ModelRole;
  /** Which system-prompt variant to build. Subagents pass their own. */
  systemPromptVariant?: "main" | "subagent-general" | "subagent-explore";
}

export class Agent {
  private client: AgentClient;
  private messages: ChatMessage[] = [];
  private toolsByName: Map<string, Tool>;
  /** The tests as they were before this run first touched anything. */
  private tests?: Promise<TestSnapshot | undefined>;
  /** After a run: what the user should hear about existing tests it changed. */
  changedTests?: string;
  private totalTokens = 0;
  private totalCachedTokens = 0;
  private totalPromptTokens = 0;
  private totalCompletionTokens = 0;
  /** The limit the user was already warned about getting close to. */
  private warnedLimit?: number;
  /**
   * prompt_tokens the API reported for the most recent request — the exact size
   * of the conversation as the model saw it. Cleared after a compaction, when
   * it no longer describes the messages we hold.
   */
  private lastPromptTokens: number | undefined;
  /** Role for every turn of this agent unless a one-shot override is pending. */
  private modelRole: ModelRole = "default";
  /** Override for the very next turn only. null when nothing is pending. */
  private nextModelRole: ModelRole | null = null;

  constructor(private opts: AgentOptions) {
    spendOf(opts.config); // before anyone copies the config
    this.client = opts.client ?? new OpenAIClient(opts.config);
    this.toolsByName = new Map(opts.tools.map((t) => [t.name, t]));
    if (opts.modelRole) this.modelRole = opts.modelRole;

    this.messages.push({ role: "system", content: this.renderSystemPrompt() });
  }

  private renderSystemPrompt(): string {
    return buildSystemPrompt({
      config: this.opts.config,
      tools: this.opts.tools,
      extras: this.opts.systemPromptExtras ?? [],
      variant: this.opts.systemPromptVariant,
    });
  }

  /**
   * Rebuild the system prompt in place. The prompt embeds persistent memory and
   * project instructions, and it was built once in the constructor — so a
   * memory saved with /remember did not reach the model until the next restart.
   * The prompt's stable-prefix-first layout means only the tail changes, so the
   * provider's prefix cache survives this.
   */
  refreshSystemPrompt(): void {
    const sys = this.renderSystemPrompt();
    if (this.messages[0]?.role === "system") this.messages[0] = { role: "system", content: sys };
    else this.messages.unshift({ role: "system", content: sys });
  }

  /** Signs the session. Set it before the first message. */
  recorder?: TranscriptRecorder;

  get conversation(): ChatMessage[] {
    return this.messages;
  }

  replaceConversation(messages: ChatMessage[]): void {
    // Keep our current system prompt; the resumed session's system prompt may be stale.
    const sys = this.messages[0];
    const incoming = messages.filter((m) => m.role !== "system");
    this.messages = [sys, ...incoming];
  }

  get usage() {
    return {
      totalTokens: this.totalTokens,
      totalCachedTokens: this.totalCachedTokens,
      totalPromptTokens: this.totalPromptTokens,
      totalCompletionTokens: this.totalCompletionTokens,
      /** All of claw's calls, not only this agent's. */
      totalCostUSD: spendOf(this.opts.config).totalUSD,
      cacheHitRate: this.totalPromptTokens > 0 ? this.totalCachedTokens / this.totalPromptTokens : 0,
    };
  }

  pushUser(content: string | ContentPart[]): void {
    // Close a turn that broke off first, so its repair lands before this message.
    this.repair();
    this.append({ role: "user", content });
  }

  /** Every addition to the transcript goes through here, so none goes unsigned. */
  private append(m: ChatMessage, meta?: { isError?: boolean }): void {
    this.messages.push(m);
    this.recorder?.message(m, meta);
  }

  /**
   * Heal any orphaned tool_call_ids. Compaction, thrown hooks, or aborted
   * dispatches can leave the conversation with an assistant tool_call that has
   * no matching tool response, which OpenAI rejects with a 400 that persists
   * across retries until repaired.
   */
  private repair(): void {
    const before = new Set(this.messages);
    const r = sanitizeMessages(this.messages);
    for (const m of this.messages) if (!before.has(m)) this.recorder?.message(m, { isError: true });
    if ((r.injected || r.dropped || r.reordered) && process.env.CLAW_DEBUG) {
      console.error(`[claw] sanitized conversation: injected=${r.injected} dropped=${r.dropped} reordered=${r.reordered}`);
    }
  }

  /** Use `role` for the next turn only, then revert to the standing role. */
  setNextRole(role: ModelRole): void {
    this.nextModelRole = role;
  }

  /** Force a compaction pass right now, regardless of threshold. Returns [before, after] tokens or null. */
  async forceCompact(): Promise<{ before: number; after: number; summary: string } | null> {
    const before = this.lastPromptTokens ?? estimateTokens(this.messages);
    let compacted: ChatMessage[] | null = null;
    try {
      compacted = await compactIfNeeded(
        this.messages,
        this.opts.config,
        this.client,
        true,
        this.lastPromptTokens
      );
    } catch {
      // /compact reports "nothing to compact" rather than throwing at the UI.
      return null;
    }
    if (!compacted) return null;
    this.messages = compacted;
    this.recorder?.compacted(compacted[1].content as string);
    this.lastPromptTokens = undefined;
    return { before, after: estimateTokens(this.messages), summary: this.messages[1].content as string };
  }

  clear(keepSystem = true): void {
    if (keepSystem && this.messages[0]?.role === "system") {
      this.messages = [this.messages[0]];
    } else {
      this.messages = [];
    }
  }

  /**
   * Run the agent loop until the model stops requesting tools or the abort signal fires.
   */
  async run(handler: AgentEventHandler, abortSignal?: AbortSignal): Promise<void> {
    this.tests = undefined;
    this.changedTests = undefined;
    // The last event is held back, so that what claw has to add comes before it.
    let last: AgentEvent | undefined;
    await this.loop((evt) => {
      if (evt.type === "done" || evt.type === "error") last = evt;
      else handler(evt);
    }, abortSignal);
    const before = await (this.tests as Promise<TestSnapshot | undefined> | undefined);
    this.changedTests = await before?.report();
    if (this.changedTests) handler({ type: "warning", data: this.changedTests });
    if (last) handler(last);
  }

  private async loop(handler: AgentEventHandler, abortSignal?: AbortSignal): Promise<void> {
    const ctx: ToolContext = {
      config: this.opts.config,
      abortSignal,
      permissionCheck: this.opts.permissionCheck,
      spawnSubagent: this.opts.spawnSubagent,
    };

    const maxTurns = this.opts.config.maxTurns;
    let turn = 0;
    /** Whether the model was sent back to the tests it changed. Once is enough. */
    let asked = false;

    while (true) {
      if (abortSignal?.aborted) {
        handler({ type: "error", data: "aborted" });
        return;
      }

      if (turn >= maxTurns) {
        handler({
          type: "error",
          data: `max turns reached (${maxTurns}). Use /config or settings.json to raise the limit.`,
        });
        return;
      }
      turn++;

      // Compact context if approaching limit. PreCompact hook may veto.
      const before = this.lastPromptTokens ?? estimateTokens(this.messages);
      const limit = Math.floor(this.opts.config.contextWindow * this.opts.config.compactThreshold);
      let vetoed = false;
      if (this.opts.runHook && before >= limit) {
        // Same hardening as the tool-use hooks: a throwing hook must not take
        // the run down.
        try {
          const outcomes = await this.opts.runHook("PreCompact", {
            tokens: before,
            limit,
          });
          vetoed = outcomes.some((o) => o.blocked);
          if (vetoed) {
            handler({ type: "compaction", data: { skipped: "blocked by PreCompact hook" } });
          }
        } catch (e: any) {
          handler({ type: "compaction", data: { skipped: `PreCompact hook crashed: ${e?.message ?? e}` } });
        }
      }
      // Compaction is a model call, so it can be aborted or simply fail. An
      // abort is the caller stopping the run; anything else is not worth losing
      // the turn over, since the request may still fit unsummarized.
      try {
        const compacted = vetoed
          ? null
          : await compactIfNeeded(
              this.messages,
              this.opts.config,
              this.client,
              false,
              this.lastPromptTokens,
              abortSignal
            );
        if (compacted) {
          const after = estimateTokens(compacted);
          this.messages = compacted;
          this.recorder?.compacted(compacted[1].content as string);
          this.lastPromptTokens = undefined;
          handler({ type: "compaction", data: { beforeTokens: before, afterTokens: after, summary: compacted[1].content } });
        }
      } catch (e: any) {
        if (abortSignal?.aborted) {
          handler({ type: "error", data: "aborted" });
          return;
        }
        handler({ type: "compaction", data: { skipped: `compaction failed: ${e?.message ?? e}` } });
      }

      if (abortSignal?.aborted) {
        handler({ type: "error", data: "aborted" });
        return;
      }

      this.repair();

      const role: ModelRole = this.nextModelRole ?? this.modelRole;
      this.nextModelRole = null;
      const turnModel = resolveModel(this.opts.config, role);
      let completion;
      try {
        checkCostLimit(this.opts.config, turnModel);
        completion = await this.client.complete(this.messages, this.opts.tools, {
          abortSignal,
          stream: true,
          modelRole: role,
          onDelta: (text) => handler({ type: "text_delta", data: text }),
        });
      } catch (e: any) {
        handler({ type: "error", data: e?.message ?? String(e) });
        return;
      }

      if (completion.usage) {
        this.lastPromptTokens = completion.usage.prompt_tokens;
        this.totalTokens += completion.usage.total_tokens;
        this.totalPromptTokens += completion.usage.prompt_tokens;
        this.totalCompletionTokens += completion.usage.completion_tokens;
        this.totalCachedTokens += completion.usage.cached_tokens;
        recordUsage(this.opts.config, turnModel, completion.usage, { role });
        handler({
          type: "usage",
          data: {
            ...completion.usage,
            totalCostUSD: spendOf(this.opts.config).totalUSD,
            model: turnModel,
            role,
          },
        });
      } else {
        const received = (completion.content ?? "").length + JSON.stringify(completion.tool_calls).length;
        recordEstimate(this.opts.config, turnModel, JSON.stringify(this.messages).length, received, role);
      }
      const max = this.opts.config.maxCostUSD;
      const spent = spendOf(this.opts.config).totalUSD;
      if (max !== undefined && spent >= max * 0.8 && spent < max && this.warnedLimit !== max) {
        this.warnedLimit = max;
        handler({ type: "warning", data: `${usd(spent)} of the ${usd(max)} cost limit is spent.` });
      }

      // Append assistant turn (with any tool calls) to the conversation.
      this.append({
        role: "assistant",
        content: completion.content,
        tool_calls: completion.tool_calls.length > 0 ? completion.tool_calls : undefined,
        ...(completion.replay ? { replay: completion.replay } : {}),
      });

      if (completion.content) {
        handler({ type: "text", data: completion.content });
      }

      // finish_reason "length" means the model was cut off mid-output. With no
      // tool calls the loop would otherwise emit `done` and the truncated text
      // would read as a finished answer. A truncated tool call is worse: its
      // arguments fail to parse and the call is dropped, so the turn looks like
      // a plain text reply.
      if (completion.finish_reason === "length") {
        handler({
          type: "warning",
          data: `response hit the output token limit and was cut off${
            this.opts.config.maxTokens ? ` (maxTokens=${this.opts.config.maxTokens})` : ""
          }. Treat it as incomplete — raise maxTokens or ask for a smaller piece of work.`,
        });
      }

      if (completion.tool_calls.length === 0) {
        if (!asked && this.opts.config.checkChangedTests !== false && !this.opts.systemPromptVariant?.startsWith("subagent")) {
          asked = true;
          const question = await (await this.tests)?.question();
          if (question && !abortSignal?.aborted && turn < maxTurns) {
            handler({ type: "warning", data: "Existing tests were changed. Asking the model to check them against the originals." });
            this.append({ role: "user", content: question });
            continue;
          }
        }
        handler({ type: "done", data: { finishReason: completion.finish_reason } });
        return;
      }

      // Execute tool calls in parallel, except that an edit takes its place in
      // line: a test run sent along with edits must see all of them. Preserve original order when appending tool messages.
      // Use allSettled so that even if executeTool throws unexpectedly (despite its own
      // try/catch), every assistant tool_call still gets a paired tool message — otherwise
      // OpenAI rejects subsequent requests with "tool_call_ids did not have response messages".
      const started: { ordered: boolean; result: Promise<{ content: string; isError: boolean }> }[] = [];
      for (const call of completion.tool_calls) {
        const ordered = this.toolsByName.get(call.function.name)?.ordered === true;
        const before = started.filter((s) => ordered || s.ordered).map((s) => s.result);
        // A command sent along with an edit counts on it: testing or committing
        // without the change would mislead. Other edits check their own text.
        const needsEdits = !ordered && this.toolsByName.get(call.function.name)?.mutates === true;
        const result = before.length
          ? Promise.allSettled(before).then((done) => {
              const failed = done.some((d) => d.status === "rejected" || d.value.isError);
              if (!needsEdits || !failed) return this.executeTool(call, ctx, handler);
              const content = "Not run: an edit before it in the same response failed. Fix that edit first.";
              handler({ type: "tool_result", data: { name: call.function.name, content, isError: true, callId: call.id } });
              return { content, isError: true };
            })
          : this.executeTool(call, ctx, handler);
        started.push({ ordered, result });
      }
      const settled = await Promise.allSettled(started.map((s) => s.result));
      for (let i = 0; i < completion.tool_calls.length; i++) {
        const call = completion.tool_calls[i];
        const outcome = settled[i];
        const { content, isError } =
          outcome.status === "fulfilled"
            ? outcome.value
            : { content: `Error in ${call.function.name}: ${(outcome.reason as any)?.message ?? String(outcome.reason)}`, isError: true };
        this.append(
          {
            role: "tool",
            tool_call_id: call.id,
            name: call.function.name,
            content: truncateForModel(content, this.opts.config.maxToolResultChars),
          },
          { isError }
        );
      }
    }
  }

  private async executeTool(
    call: ToolCall,
    ctx: ToolContext,
    handler: AgentEventHandler
  ): Promise<{ content: string; isError: boolean }> {
    const reject = (msg: string) => {
      handler({
        type: "tool_result",
        data: { name: call.function.name, content: msg, isError: true, callId: call.id },
      });
      return { content: msg, isError: true };
    };

    const tool = this.toolsByName.get(call.function.name);
    if (!tool) return reject(`Tool not found: ${call.function.name}`);

    let parsedInput: any;
    try {
      parsedInput = call.function.arguments ? JSON.parse(call.function.arguments) : {};
    } catch (e: any) {
      return reject(`Invalid JSON arguments for ${tool.name}: ${e?.message ?? String(e)}`);
    }

    // Validate against the tool's schema BEFORE calling run(). Missing required
    // fields previously crashed inside Node internals (e.g. path.resolve(undefined))
    // and surfaced as confusing errors like 'paths[0] must be of type string'.
    // Validation must run BEFORE null-normalization — strict-mode optional fields
    // arrive as legitimate nulls that we must NOT confuse with truly-missing keys.
    const validationError = validateToolInput(parsedInput, tool.parameters, tool.mayBeEmpty);
    if (validationError) return reject(`${tool.name}: ${validationError}`);

    // Strict-mode schemas force optional fields to be present (often as null).
    // Tools were written against the non-strict shape, so collapse nulls back
    // to undefined before dispatch.
    normalizeNulls(parsedInput);

    handler({
      type: "tool_call",
      data: { name: tool.name, input: parsedInput, preview: tool.preview?.(parsedInput), callId: call.id },
    });

    // PreToolUse hook — exit code 2 vetoes the call entirely. A throwing
    // hook must NOT crash the dispatch loop; treat it as "not blocked".
    if (this.opts.runHook) {
      try {
        const outcomes = await this.opts.runHook("PreToolUse", {
          tool_name: tool.name,
          tool_input: parsedInput,
          cwd: this.opts.config.workdir, // a subagent may work in a worktree
        });
        const blocked = outcomes.find((o) => o.blocked);
        if (blocked) {
          const msg = `Blocked by PreToolUse hook: ${blocked.stderr.trim() || "(no message)"}`;
          handler({ type: "tool_result", data: { name: tool.name, content: msg, isError: true, callId: call.id } });
          return { content: msg, isError: true };
        }
      } catch (e: any) {
        handler({
          type: "tool_result",
          data: { name: tool.name, content: `PreToolUse hook crashed (ignored): ${e?.message ?? String(e)}`, isError: false, callId: call.id },
        });
      }
    }

    // Permission check — a throwing check (user aborted prompt, etc.) must not
    // leak; treat as a denial so the conversation stays coherent.
    if (tool.needsPermission || tool.paths) {
      let decision: { allow: boolean; reason?: string };
      try {
        const locate = () => (tool.paths ? resolveAccess(ctx.config, tool.paths(parsedInput)) : undefined);
        const access = locate();
        decision = await ctx.permissionCheck(tool.name, parsedInput, { mutates: tool.mutates, access });
        // The answer may have taken a while, with other calls running meanwhile.
        if (decision.allow && JSON.stringify(locate()) !== JSON.stringify(access)) {
          decision = { allow: false, reason: "the path led somewhere else by the time it was approved" };
        }
      } catch (e: any) {
        decision = { allow: false, reason: `permission check failed: ${e?.message ?? String(e)}` };
      }
      if (!decision.allow) {
        const msg = `Permission denied for ${tool.name}: ${decision.reason ?? "(no reason)"}`;
        handler({ type: "tool_result", data: { name: tool.name, content: msg, isError: true, callId: call.id } });
        return { content: msg, isError: true };
      }
    }

    let resultContent = "";
    let resultIsError = false;
    try {
      const runCtx: ToolContext = {
        ...ctx,
        callId: call.id,
        onProgress: (chunk: string) =>
          handler({ type: "tool_progress", data: { callId: call.id, name: tool.name, chunk } }),
      };
      // Before the first call that can change a file; reading costs nothing.
      if (tool.mutates || tool.name === "Task") await (this.tests ??= TestSnapshot.take(this.opts.config.workdir));
      const result = await tool.run(parsedInput, runCtx);
      resultContent = result.content;
      resultIsError = !!result.isError;
      handler({
        type: "tool_result",
        data: { name: tool.name, content: result.content, isError: result.isError, display: result.display, callId: call.id },
      });
    } catch (e: any) {
      resultContent = `Error in ${tool.name}: ${e?.message ?? String(e)}`;
      resultIsError = true;
      handler({ type: "tool_result", data: { name: tool.name, content: resultContent, isError: true, callId: call.id } });
    }

    // PostToolUse hook — same hardening: a thrown hook must not orphan this tool_call.
    if (this.opts.runHook) {
      try {
        await this.opts.runHook("PostToolUse", {
          tool_name: tool.name,
          tool_input: parsedInput,
          cwd: this.opts.config.workdir,
          tool_output: resultContent,
          is_error: resultIsError,
        });
      } catch (e: any) {
        // Surface to the UI but don't propagate — the tool already ran and we
        // owe the model a tool message no matter what.
        handler({
          type: "tool_result",
          data: { name: tool.name, content: `PostToolUse hook crashed (ignored): ${e?.message ?? String(e)}`, isError: false, callId: call.id },
        });
      }
    }

    return { content: resultContent, isError: resultIsError };
  }
}
