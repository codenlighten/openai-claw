import React, { useEffect, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";
import { findCommand } from "../../commands/index.js";
import { prepareUserMessage } from "../../input.js";
import { saveSession } from "../../session.js";
import { notify } from "../../notifications/index.js";
import { MessageView } from "./MessageView.js";
import { PermissionPrompt } from "./PermissionPrompt.js";
import { StatusBar } from "./StatusBar.js";
import { SlashSuggest, firstMatch } from "./SlashSuggest.js";
let idCounter = 0;
const nextId = () => `id-${++idCounter}`;
export function App({ agent, config, permissions, hooks, sessionAttestor }) {
    const { exit } = useApp();
    const [history, setHistory] = useState([
        { kind: "system", id: nextId(), text: `workdir: ${config.workdir}` },
        { kind: "system", id: nextId(), text: "type /help for commands, /exit to quit, Ctrl-C to abort" },
    ]);
    const [streamingItem, setStreamingItem] = useState(null);
    const [liveTool, setLiveTool] = useState(null);
    const liveToolRef = useRef(null);
    const [input, setInput] = useState("");
    const [busy, setBusy] = useState(false);
    const [pending, setPending] = useState(null);
    const [totalTokens, setTotalTokens] = useState(0);
    const [totalCostUSD, setTotalCostUSD] = useState(0);
    const aborterRef = useRef(null);
    // Wire the permission manager to prompt us via state.
    useEffect(() => {
        permissions.setPrompter((req) => new Promise((resolve) => {
            setPending({ ...req, resolve: (answer) => { setPending(null); resolve(answer); } });
        }));
    }, [permissions]);
    useInput((inputChar, key) => {
        if (pending)
            return; // PermissionPrompt owns input while open
        if (key.ctrl && inputChar === "c") {
            if (aborterRef.current) {
                aborterRef.current.abort();
                push({ kind: "error", id: nextId(), text: "aborted" });
            }
            else {
                exit();
            }
            return;
        }
        if (key.tab && input.startsWith("/")) {
            const match = firstMatch(input, config);
            if (match)
                setInput("/" + match + " ");
        }
    });
    function push(item) {
        setHistory((h) => [...h, item]);
    }
    const sessionRef = useRef({});
    const reviewRef = useRef({}).current;
    async function submit(text) {
        setInput("");
        if (!text.trim())
            return;
        if (text.startsWith("/")) {
            const [head, ...rest] = text.slice(1).split(/\s+/);
            const args = rest.join(" ");
            const cmd = findCommand(head, config);
            if (!cmd) {
                push({ kind: "error", id: nextId(), text: `unknown command: /${head}` });
                return;
            }
            // Capture console.log output from slash commands.
            const buf = [];
            const original = console.log;
            console.log = (...a) => buf.push(a.map(String).join(" "));
            let cmdError = null;
            try {
                await cmd.run(args, { agent, config, permissions, exit, sessionRef: sessionRef.current, reviewRef, attestor: sessionAttestor });
            }
            catch (e) {
                // try/finally without a catch restored console.log and then let the
                // rejection escape the submit handler.
                cmdError = `/${head} failed: ${e?.message ?? e}`;
            }
            finally {
                console.log = original;
            }
            if (buf.length)
                push({ kind: "system", id: nextId(), text: buf.join("\n") });
            if (cmdError)
                push({ kind: "error", id: nextId(), text: cmdError });
            return;
        }
        if (text.startsWith("!")) {
            const cmd = text.slice(1).trim();
            const { spawnSync } = await import("node:child_process");
            const res = spawnSync("bash", ["-c", cmd], { cwd: config.workdir, encoding: "utf8" });
            push({ kind: "system", id: nextId(), text: `$ ${cmd}` });
            push({
                kind: "tool_result",
                id: nextId(),
                tool: "shell",
                content: (res.stdout ?? "") + (res.stderr ? "\n[stderr]\n" + res.stderr : ""),
                isError: res.status !== 0,
            });
            return;
        }
        const hookOutcomes = await hooks.run("UserPromptSubmit", { user_prompt: text });
        const blocked = hookOutcomes.find((h) => h.blocked);
        if (blocked) {
            push({ kind: "error", id: nextId(), text: `[blocked by hook] ${blocked.stderr.trim()}` });
            return;
        }
        const prepared = prepareUserMessage(text, config);
        const userLine = prepared.attachments.length
            ? `${text}\n  attached: ${prepared.attachments.join(", ")}`
            : text;
        push({ kind: "user", id: nextId(), text: userLine });
        sessionAttestor?.recordUserPrompt(prepared.content);
        agent.pushUser(prepared.content);
        setBusy(true);
        aborterRef.current = new AbortController();
        let streamBuffer = "";
        const streamId = nextId();
        const handler = (evt) => {
            sessionAttestor?.onAgentEvent(evt);
            switch (evt.type) {
                case "text_delta":
                    streamBuffer += evt.data;
                    setStreamingItem({ kind: "assistant", id: streamId, text: streamBuffer, streaming: true });
                    break;
                case "text":
                    if (streamBuffer) {
                        push({ kind: "assistant", id: streamId, text: streamBuffer });
                        streamBuffer = "";
                        setStreamingItem(null);
                    }
                    else {
                        push({ kind: "assistant", id: nextId(), text: evt.data });
                    }
                    break;
                case "tool_call": {
                    if (streamBuffer) {
                        push({ kind: "assistant", id: streamId, text: streamBuffer });
                        streamBuffer = "";
                        setStreamingItem(null);
                    }
                    const d = evt.data;
                    const item = {
                        kind: "tool_call",
                        id: nextId(),
                        tool: d.name,
                        preview: d.preview ?? d.name,
                        callId: d.callId,
                        progress: "",
                    };
                    push(item);
                    liveToolRef.current = item;
                    setLiveTool(null);
                    break;
                }
                case "tool_progress": {
                    const d = evt.data;
                    const live = liveToolRef.current;
                    if (live && live.kind === "tool_call" && live.callId === d.callId) {
                        live.progress = ((live.progress ?? "") + d.chunk).slice(-4000);
                        setLiveTool({ ...live });
                    }
                    break;
                }
                case "tool_result": {
                    const d = evt.data;
                    liveToolRef.current = null;
                    setLiveTool(null);
                    push({
                        kind: "tool_result",
                        id: nextId(),
                        tool: d.name,
                        content: d.content,
                        isError: !!d.isError,
                        display: d.display,
                    });
                    break;
                }
                case "usage": {
                    const u = evt.data;
                    setTotalTokens((t) => t + u.total_tokens);
                    if (typeof u.totalCostUSD === "number")
                        setTotalCostUSD(u.totalCostUSD);
                    break;
                }
                case "compaction": {
                    const d = evt.data;
                    const text = d.skipped
                        ? `▼ compaction skipped: ${d.skipped}`
                        : `▼ context compacted ${d.beforeTokens}→${d.afterTokens} tokens`;
                    push({ kind: "system", id: nextId(), text });
                    break;
                }
                case "warning":
                    push({ kind: "system", id: nextId(), text: `! ${evt.data}` });
                    break;
                case "error":
                    push({ kind: "error", id: nextId(), text: String(evt.data) });
                    break;
                case "done":
                    hooks.run("Stop", {});
                    break;
            }
        };
        const turnStart = Date.now();
        try {
            await agent.run(handler, aborterRef.current.signal);
        }
        catch (e) {
            push({ kind: "error", id: nextId(), text: e?.message ?? String(e) });
        }
        finally {
            if (streamBuffer)
                push({ kind: "assistant", id: streamId, text: streamBuffer });
            setStreamingItem(null);
            aborterRef.current = null;
            setBusy(false);
            let savedId;
            try {
                const { id } = saveSession(config, agent.conversation, sessionRef.current.current);
                sessionRef.current.current = id;
                savedId = id;
            }
            catch { }
            if (savedId && sessionAttestor?.enabled) {
                const sidecar = await sessionAttestor.writeSidecar(savedId);
                if (sidecar) {
                    push({ kind: "system", id: nextId(), text: `[attest] ${sessionAttestor.leafCount} leaf(s) signed` });
                }
            }
            const durationSec = (Date.now() - turnStart) / 1000;
            notify(config, {
                kind: "Stop",
                title: "turn complete",
                body: `(${durationSec.toFixed(1)}s)`,
                durationSec,
            }).catch(() => { });
        }
    }
    return (React.createElement(Box, { flexDirection: "column" },
        React.createElement(Static, { items: history }, (item) => React.createElement(MessageView, { key: item.id, item: item })),
        liveTool && React.createElement(MessageView, { item: liveTool }),
        streamingItem && React.createElement(MessageView, { item: streamingItem }),
        pending && React.createElement(PermissionPrompt, { pending: pending }),
        React.createElement(SlashSuggest, { input: input, config: config }),
        React.createElement(StatusBar, { config: config, busy: busy, totalTokens: totalTokens, totalCostUSD: totalCostUSD }),
        React.createElement(Box, { marginTop: 1 },
            React.createElement(Text, { color: "cyan", bold: true }, "❯ "),
            React.createElement(TextInput, { value: input, onChange: setInput, onSubmit: submit, 
                // The key that answers a permission prompt must not be typed here too.
                focus: !pending, placeholder: busy ? "(thinking… input queues)" : "ask anything or /help" }))));
}
//# sourceMappingURL=App.js.map