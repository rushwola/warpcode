/**
 * 脚手架向导（spec 附录 A.1，偏差 2：backdrop + role="dialog"，不用原生 dialog）。
 *
 * 仓内零原生 <dialog> 先例且 jsdom 对 showModal 支持弱，复用 settings-modal 的
 * backdrop 范式：Esc / 点遮罩 / 关闭按钮三种退出，弹窗本体 stopPropagation。
 * 名字规则在客户端抄一份 loader 的 SAFE_NAME_PATTERN 做实时提示（边界规则五 b
 * 不允许值引入内核）——服务端脏腑仍会再校验一次，客户端校验只为省一次往返。
 */
import { useEffect, useState } from "react";
import type { ScaffoldTemplateId } from "../../../lib/plugin-files-client.js";
import styles from "./studio-view.module.css";

/** 结构副本：真身是 loader/manifest.ts 的 SAFE_NAME_PATTERN，改规则两边一起红。 */
const SAFE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i;

const TEMPLATES: Array<{ id: ScaffoldTemplateId; label: string; hint: string }> = [
  { id: "needle", label: "needle（host 半）", hint: "plugin.json + 一根教学针，纯宿主插件" },
  {
    id: "needle-client",
    label: "needle-client（host + client）",
    hint: "追加 client/ 半与 ui-bridge 模板，带沙箱 iframe UI",
  },
];

export interface ScaffoldDialogProps {
  open: boolean;
  onClose: () => void;
  /** 创建回调由 StudioView 提供：成功后刷新名录/文件树并打开新文件。 */
  onCreate: (name: string, template: ScaffoldTemplateId) => Promise<void>;
}

export function ScaffoldDialog({ open, onClose, onCreate }: ScaffoldDialogProps) {
  const [name, setName] = useState("");
  const [template, setTemplate] = useState<ScaffoldTemplateId>("needle");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 每次打开都重置到初始态：上次的名字/错误不带进下一次向导。
  useEffect(() => {
    if (open) {
      setName("");
      setTemplate("needle");
      setPending(false);
      setError(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const trimmed = name.trim();
  const nameValid = SAFE_NAME_PATTERN.test(trimmed);
  const canSubmit = nameValid && !pending;

  async function submit(): Promise<void> {
    if (!canSubmit) return;
    setPending(true);
    setError(null);
    try {
      await onCreate(trimmed, template);
      onClose();
    } catch (caught) {
      // 传输错误（409 重名/400 坏形状）直接显服务端消息，不做本地猜测。
      setError(caught instanceof Error ? caught.message : String(caught));
      setPending(false);
    }
  }

  return (
    <div className={styles.backdrop} role="presentation" onClick={onClose}>
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label="新建部件插件"
        onClick={(event) => event.stopPropagation()}
      >
        <header className={styles.dialogHeader}>
          <span>新建部件插件</span>
          <button
            type="button"
            className={styles.iconBtn}
            title="关闭（Esc）"
            aria-label="关闭向导"
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <div className={styles.dialogBody}>
          <label className={styles.fieldLabel} htmlFor="scaffold-name">
            插件名（同时是 .warpcode/plugins/ 下的目录名）
          </label>
          <input
            id="scaffold-name"
            className={styles.textInput}
            placeholder="例如 my-needle"
            value={name}
            // 飞行中锁住输入，避免提交期间改名造成回程与界面不一致。
            disabled={pending}
            onChange={(event) => {
              setName(event.target.value);
              setError(null);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") void submit();
            }}
          />
          {name.length > 0 && !nameValid ? (
            <p className={styles.fieldError} role="alert">
              只允许字母数字、点、下划线、连字符，且不得以点开头
            </p>
          ) : null}

          <fieldset className={styles.templateFieldset}>
            <legend>模板</legend>
            {TEMPLATES.map((option) => (
              <label key={option.id} className={styles.templateRadio}>
                <input
                  type="radio"
                  name="scaffold-template"
                  value={option.id}
                  checked={template === option.id}
                  disabled={pending}
                  onChange={() => setTemplate(option.id)}
                />
                <span>
                  <strong>{option.label}</strong>
                  <small>{option.hint}</small>
                </span>
              </label>
            ))}
          </fieldset>

          {error ? (
            <p className={styles.fieldError} role="alert">
              {error}
            </p>
          ) : null}
        </div>

        <footer className={styles.dialogFooter}>
          <button
            type="button"
            className={styles.ghostBtn}
            onClick={onClose}
            disabled={pending}
          >
            取消
          </button>
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={!canSubmit}
            onClick={() => void submit()}
          >
            {pending ? "创建中…" : "创建"}
          </button>
        </footer>
      </div>
    </div>
  );
}
