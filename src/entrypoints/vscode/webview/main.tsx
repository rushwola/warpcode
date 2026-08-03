/**
 * Webview entry: renders the Preact chat UI.
 *
 * This file gets bundled separately (via esbuild) into
 * vscode/dist/webview.js and loaded by the provider's HTML.
 */

import { render, h } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { HostToWebviewMessage } from "./runtime-host.js";
import { Chat } from "./components/Chat.js";
import { SetupForm } from "./components/SetupForm.js";
import type { PermissionPrompt, PermissionMode } from "../../../runtime/types.js";

type ToolInvocation = {
  toolCallId: string;
  name: string;
  input: unknown;
  status: "running" | "succeeded" | "failed";
  output?: string;
  isError?: boolean;
  durationMs?: number;
};

type ChatMessage =
  | { id: string; role: "user"; text: string }
  | { id: string; role: "assistant"; text: string; done: boolean; tools: ToolInvocation[] };

type PermissionRequest = {
  requestId: string;
  prompt: PermissionPrompt;
};

import { vscode } from "./lib/vscode.js";
const api = vscode();

export function App() {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [status, setStatus] = useState<string>("idle");
  const [error, setError] = useState<string | null>(null);
  const [permission, setPermission] = useState<PermissionRequest | null>(null);
  // Start as unconfigured; extension host sends 'initial_state' once it
  // determines whether config exists. This prevents briefly showing Chat
  // then jumping back to SetupForm on first message.
  const [configured, setConfigured] = useState(false);
  const [mode, setMode] = useState<PermissionMode | null>(null);

  // Track the in-progress assistant message id so deltas attach to it.
  const streamingId = useRef<string | null>(null);

  useEffect(() => {
    const handler = (event: MessageEvent<HostToWebviewMessage>) => {
      const msg = event.data;
      // eslint-disable-next-line no-console
      console.log("[warpcode-webview] received", msg?.type);
      switch (msg.type) {
        case "initial_state":
          setConfigured(msg.configured);
          break;
        case "runtime_ready":
          setConfigured(true);
          setError(null);
          break;
        case "runtime_failed":
          setConfigured(false);
          setError(msg.error);
          break;
        case "config_saved":
          // setup form will be replaced by chat as runtime starts
          break;
        case "user_message": {
          setMessages((prev) => [
            ...prev,
            { id: crypto.randomUUID(), role: "user", text: msg.text },
          ]);
          break;
        }
        case "assistant_delta": {
          setMessages((prev) => {
            if (streamingId.current) {
              return prev.map((m) =>
                m.role === "assistant" && m.id === streamingId.current
                  ? { ...m, text: m.text + msg.text }
                  : m,
              );
            }
            // Start a new assistant message
            const id = crypto.randomUUID();
            streamingId.current = id;
            return [
              ...prev,
              { id, role: "assistant", text: msg.text, done: false, tools: [] },
            ];
          });
          break;
        }
        case "assistant_done":
        case "turn_complete": {
          streamingId.current = null;
          setMessages((prev) =>
            prev.map((m) =>
              m.role === "assistant" && !m.done ? { ...m, done: true } : m,
            ),
          );
          break;
        }
        case "tool_started": {
          setMessages((prev) => {
            const id = streamingId.current ?? crypto.randomUUID();
            if (!streamingId.current) streamingId.current = id;
            const tool: ToolInvocation = {
              toolCallId: msg.toolCallId,
              name: msg.name,
              input: msg.input,
              status: "running",
            };
            const existing = prev.find((m) => m.role === "assistant" && m.id === id);
            if (existing && existing.role === "assistant") {
              return prev.map((m) =>
                m.id === id && m.role === "assistant"
                  ? { ...m, tools: [...m.tools, tool] }
                  : m,
              );
            }
            return [
              ...prev,
              { id, role: "assistant", text: "", done: false, tools: [tool] },
            ];
          });
          break;
        }
        case "tool_finished": {
          setMessages((prev) =>
            prev.map((m) => {
              if (m.role !== "assistant") return m;
              return {
                ...m,
                tools: m.tools.map((t) =>
                  t.toolCallId === msg.toolCallId
                    ? {
                        ...t,
                        status: msg.isError ? "failed" : "succeeded",
                        output: msg.content,
                        isError: msg.isError,
                        durationMs: msg.durationMs,
                      }
                    : t,
                ),
              };
            }),
          );
          break;
        }
        case "permission_requested":
          setPermission({ requestId: msg.requestId, prompt: msg.prompt });
          break;
        case "permission_resolved":
          setPermission(null);
          break;
        case "status":
          setStatus(msg.status);
          break;
        case "error":
          setError(msg.message);
          break;
        case "mode_changed":
          setMode(msg.mode);
          break;
        case "usage":
        case "todo_updated":
          // MVP: no dedicated UI yet; tools/todos visible via tool cards
          break;
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, []);

  const send = useCallback((text: string) => {
    if (!text.trim()) return;
    api.postMessage({ type: "send_message", text });
  }, []);

  const respondPermission = useCallback((approved: boolean) => {
    if (!permission) return;
    api.postMessage({
      type: "permission_response",
      requestId: permission.requestId,
      approved,
    });
  }, [permission]);

  const setPermissionMode = useCallback((m: PermissionMode) => {
    api.postMessage({ type: "set_mode", mode: m });
  }, []);

  const clearChat = useCallback(() => {
    setMessages([]);
    api.postMessage({ type: "clear" });
  }, []);

  if (!configured) {
    return h(SetupForm, { initialError: error });
  }

  return h(Chat, {
    messages,
    status,
    error,
    permission,
    mode,
    onSend: send,
    onRespondPermission: respondPermission,
    onChangeMode: setPermissionMode,
    onClear: clearChat,
  });
}

// Mount
const el = document.getElementById("app");
if (el) render(h(App, null), el);
