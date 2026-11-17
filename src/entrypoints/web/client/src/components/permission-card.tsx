/**
 * 权限应答卡（spec §8.4）：plugin_trust / tool_confirm 两类判别成员共用一卡，
 * y/a/N 三按钮与 REPL 键盘协议同构。network_or_external 级隐藏"始终"——
 * α3 已规定联网不可降级，UI 不提供无效选项。
 */
import type { PermissionResponse } from "../../../../../v2/contract/commands.js";
import type { PendingPermission } from "../lib/state.js";
import { useStore } from "../store-context.js";
import styles from "./permission-card.module.css";

export function PermissionCard({ permission }: { permission: PendingPermission }) {
  const store = useStore();
  const { payload, requestId } = permission;

  const respond = (response: PermissionResponse) =>
    void store.respondPermission(requestId, response);

  const isTool = payload.kind === "tool_confirm";
  const network = isTool && payload.risk === "network_or_external";

  return (
    <section className={styles.card} role="alertdialog" aria-label="权限请求">
      <header className={styles.header}>
        <span className={`${styles.badge} ${network ? styles.network : ""}`}>
          {isTool ? "工具授权" : "插件信任"}
        </span>
        <span className={styles.title}>
          {isTool ? payload.tool : `插件 ${payload.plugin}`}
        </span>
      </header>

      {isTool ? (
        <>
          <div>{payload.title}</div>
          <code className={styles.detail}>{payload.detail}</code>
          <div className={styles.buttons}>
            <button
              type="button"
              className={`${styles.button} ${styles.primary}`}
              onClick={() => respond("allow-once")}
            >
              y · 仅本次
            </button>
            {/* 联网/外部状态强制每次确认，不渲染"始终"按钮。 */}
            {network ? null : (
              <button type="button" className={styles.button} onClick={() => respond("allow-always")}>
                a · 始终允许
              </button>
            )}
            <button
              type="button"
              className={`${styles.button} ${styles.danger}`}
              onClick={() => respond("deny")}
            >
              N · 拒绝
            </button>
          </div>
        </>
      ) : (
        <>
          <div>
            插件代码产物 hash（sha256）：
            <code className={styles.detail}>{payload.hash}</code>
          </div>
          <div className={styles.buttons}>
            <button
              type="button"
              className={`${styles.button} ${styles.primary}`}
              onClick={() => respond("allow-once")}
            >
              y · 仅本次信任
            </button>
            <button type="button" className={styles.button} onClick={() => respond("allow-always")}>
              a · 始终信任
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.danger}`}
              onClick={() => respond("deny")}
            >
              N · 拒绝
            </button>
          </div>
        </>
      )}
    </section>
  );
}
