/**
 * 历史会话列表页。
 *
 * 功能：
 * - 列出所有会话（按最后活跃时间倒序）
 * - 恢复某个会话
 * - 重命名会话（行内编辑）
 * - 删除单个会话
 * - 清空全部会话
 */

import { h } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import { vscode as getApi } from "../lib/vscode.js";
import type { HostToWebviewMessage } from "../runtime-host.js";
import type { SessionMetadata } from "../../../../persistence/session-metadata.js";
import { formatRelativeTime } from "../lib/time.js";

const api = getApi();

type Props = {
  onBack: () => void;
  onResume: (sessionId: string) => void;
};

export function SessionHistoryPage({ onBack, onResume }: Props) {
  const [sessions, setSessions] = useState<SessionMetadata[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [showClearConfirm, setShowClearConfirm] = useState(false);

  // 加载会话列表
  const loadSessions = useCallback(() => {
    setLoading(true);
    api.postMessage({ type: "list_sessions" });
  }, []);

  useEffect(() => {
    const handler = (event: MessageEvent<HostToWebviewMessage>) => {
      const msg = event.data;
      if (msg.type === "session_list") {
        setSessions(msg.sessions);
        setLoading(false);
      }
    };
    window.addEventListener("message", handler);
    loadSessions();
    return () => window.removeEventListener("message", handler);
  }, [loadSessions]);

  // 重命名相关
  const startRename = useCallback((session: SessionMetadata) => {
    setEditingId(session.id);
    setEditingName(session.name || "");
    setConfirmDeleteId(null);
    setShowClearConfirm(false);
  }, []);

  const saveRename = useCallback((sessionId: string) => {
    api.postMessage({ type: "rename_session", sessionId, name: editingName });
    setEditingId(null);
    setEditingName("");
  }, [editingName]);

  const cancelRename = useCallback(() => {
    setEditingId(null);
    setEditingName("");
  }, []);

  // 删除相关
  const confirmDelete = useCallback((sessionId: string) => {
    setConfirmDeleteId(sessionId);
    setEditingId(null);
    setShowClearConfirm(false);
  }, []);

  const doDelete = useCallback((sessionId: string) => {
    api.postMessage({ type: "delete_session", sessionId });
    setConfirmDeleteId(null);
  }, []);

  const cancelDelete = useCallback(() => {
    setConfirmDeleteId(null);
  }, []);

  // 恢复会话
  const handleResume = useCallback((sessionId: string) => {
    onResume(sessionId);
  }, [onResume]);

  // 清空全部
  const doClearAll = useCallback(() => {
    api.postMessage({ type: "clear_sessions" });
    setShowClearConfirm(false);
  }, []);

  // 显示名称：有 name 用 name，没有显示 "Untitled"
  const displayName = (s: SessionMetadata) => s.name?.trim() || "Untitled";

  return h("div", { class: "settings-page" }, [
    // 顶部：返回 + 标题
    h("div", { key: "head", class: "settings-header" }, [
      h("button", {
        key: "back",
        class: "secondary icon-btn",
        onClick: onBack,
        title: "Back to chat",
      }, "←"),
      h("div", { key: "title", style: "font-weight:600;font-size:13px" }, "History"),
      h("div", { key: "spacer", style: "width:32px" }),
    ]),

    h("div", { key: "body", class: "settings-body", style: "padding:0" }, [
      loading
        ? h("div", { style: "padding:12px;opacity:0.7;font-size:12px" }, "Loading...")
        : null,

      !loading && sessions.length === 0
        ? h("div", { style: "padding:24px 12px;text-align:center;opacity:0.6;font-size:12px" },
            "No sessions yet.\nStart a conversation to create one.")
        : null,

      !loading && sessions.length > 0
        ? h("div", { key: "list", class: "session-list" },
            sessions.map((s) => h(SessionItem, {
              key: s.id,
              session: s,
              isEditing: editingId === s.id,
              editingName,
              isConfirmDelete: confirmDeleteId === s.id,
              onStartRename: () => startRename(s),
              onEditingNameChange: setEditingName,
              onSaveRename: () => saveRename(s.id),
              onCancelRename: cancelRename,
              onResume: () => handleResume(s.id),
              onConfirmDelete: () => confirmDelete(s.id),
              onDoDelete: () => doDelete(s.id),
              onCancelDelete: cancelDelete,
            })),
          )
        : null,

      // 底部：清空全部
      !loading && sessions.length > 0
        ? h("div", {
            key: "clear-all",
            style: "padding:12px;border-top:1px solid var(--border);margin-top:auto",
          }, [
            showClearConfirm
              ? h("div", { key: "cc", style: "display:flex;flex-direction:column;gap:8px" }, [
                  h("div", { style: "font-size:12px;color:var(--error)" },
                    "Delete ALL sessions? This cannot be undone."),
                  h("div", { style: "display:flex;gap:6px" }, [
                    h("button", {
                      key: "yes",
                      style: "background:var(--error);color:white",
                      onClick: doClearAll,
                    }, "Delete all"),
                    h("button", {
                      key: "no",
                      class: "secondary",
                      onClick: () => setShowClearConfirm(false),
                    }, "Cancel"),
                  ]),
                ])
              : h("button", {
                  key: "btn",
                  class: "secondary",
                  style: "width:100%;color:var(--error)",
                  onClick: () => setShowClearConfirm(true),
                }, "Clear all sessions"),
          ])
        : null,
    ]),
  ]);
}

// ─── 单个会话项 ────────────────────────────────────────────────

type SessionItemProps = {
  session: SessionMetadata;
  isEditing: boolean;
  editingName: string;
  isConfirmDelete: boolean;
  onStartRename: () => void;
  onEditingNameChange: (v: string) => void;
  onSaveRename: () => void;
  onCancelRename: () => void;
  onResume: () => void;
  onConfirmDelete: () => void;
  onDoDelete: () => void;
  onCancelDelete: () => void;
};

function SessionItem(props: SessionItemProps) {
  const {
    session, isEditing, editingName, isConfirmDelete,
    onStartRename, onEditingNameChange, onSaveRename, onCancelRename,
    onResume, onConfirmDelete, onDoDelete, onCancelDelete,
  } = props;

  const displayName = session.name?.trim() || "Untitled";

  // 删除确认态
  if (isConfirmDelete) {
    return h("div", { class: "session-item confirm-delete" }, [
      h("div", { style: "font-size:12px;color:var(--error);margin-bottom:6px" },
        `Delete "${displayName}"?`),
      h("div", { style: "display:flex;gap:6px" }, [
        h("button", {
          key: "del",
          style: "background:var(--error);color:white;font-size:11px;padding:2px 8px",
          onClick: onDoDelete,
        }, "Delete"),
        h("button", {
          key: "cancel",
          class: "secondary",
          style: "font-size:11px;padding:2px 8px",
          onClick: onCancelDelete,
        }, "Cancel"),
      ]),
    ]);
  }

  // 重命名编辑态
  if (isEditing) {
    return h("div", { class: "session-item editing" }, [
      h("input", {
        key: "input",
        value: editingName,
        onInput: (e: Event) => onEditingNameChange((e.target as HTMLInputElement).value),
        onKeyDown: (e: KeyboardEvent) => {
          if (e.key === "Enter") onSaveRename();
          if (e.key === "Escape") onCancelRename();
        },
        autofocus: true,
        style: "flex:1;min-width:0;background:var(--input-bg);color:var(--input-fg);border:1px solid var(--input-border);padding:3px 6px;border-radius:3px;font-size:12px",
      }),
      h("button", {
        key: "save",
        class: "icon-btn",
        style: "font-size:11px;padding:2px 6px",
        onClick: onSaveRename,
        title: "Save",
      }, "✓"),
      h("button", {
        key: "cancel",
        class: "secondary icon-btn",
        style: "font-size:11px;padding:2px 6px",
        onClick: onCancelRename,
        title: "Cancel",
      }, "✕"),
    ]);
  }

  // 正常态
  return h("div", { class: "session-item" }, [
    h("div", {
      key: "info",
      style: "flex:1;min-width:0;cursor:pointer",
      onClick: onResume,
      title: "Open session",
    }, [
      h("div", {
        key: "name",
        style: "font-weight:500;font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis",
      }, displayName),
      h("div", {
        key: "meta",
        style: "font-size:11px;opacity:0.6;margin-top:2px",
      }, `${session.model} · ${session.turnCount} turns · ${formatRelativeTime(session.lastActiveAt)}`),
    ]),
    h("div", { key: "actions", style: "display:flex;gap:2px;align-items:center" }, [
      h("button", {
        key: "resume",
        class: "secondary icon-btn",
        style: "font-size:11px;padding:2px 6px",
        onClick: onResume,
        title: "Open",
      }, "Open"),
      h("button", {
        key: "rename",
        class: "secondary icon-btn",
        style: "font-size:11px;padding:2px 6px",
        onClick: onStartRename,
        title: "Rename",
      }, "✎"),
      h("button", {
        key: "delete",
        class: "secondary icon-btn",
        style: "font-size:11px;padding:2px 6px;color:var(--error)",
        onClick: onConfirmDelete,
        title: "Delete",
      }, "🗑"),
    ]),
  ]);
}
