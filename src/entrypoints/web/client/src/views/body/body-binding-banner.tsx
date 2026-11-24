/**
 * 未绑定人体引导条（v2.1-L1，线框 A.4 的最小切片）。
 *
 * 非阻断：v2.0 工作区（旧三段清单/隐式默认人体）仍可使用部件页，这里只明确告知
 * "当前编辑的不是命名人体"并给出跳转。阻断式引导（无绑定即不许创作）随阶段 8
 * 废除隐式默认装配一起启用，避免一次性切断旧工作区。
 */
import { useContext, useEffect, useState } from "react";
import { useStore } from "../../store-context.js";
import { BodyClientContext } from "./body-client-context.js";

export function BodyBindingBanner() {
  // 可选注入：生产 App 恒有 Provider；单元测试的精简渲染器可以不提供，此时横幅静默缺席，
  // 不把辅助引导变成视图渲染的硬依赖（人体库页本身仍用 throwing hook 强制 Provider）。
  const client = useContext(BodyClientContext);
  const store = useStore();
  const [binding, setBinding] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    if (!client) return;
    let alive = true;
    client
      .currentBinding()
      .then((result) => {
        if (alive) setBinding(result.body);
      })
      .catch(() => {
        if (alive) setBinding(null);
      });
    return () => {
      alive = false;
    };
  }, [client]);

  if (!client) return null;

  if (binding === undefined) return null; // 首次加载中不闪横幅。
  if (binding !== null) return null; // 已绑定命名人体，无需引导。

  return (
    <div
      role="note"
      style={{
        padding: "10px 16px",
        borderBottom: "1px solid var(--w-border, #333)",
        fontSize: 13,
        color: "var(--w-text-dim, #aaa)",
      }}
    >
      工作区未绑定命名人体——当前编辑的是项目级装配（v2.0 兼容形态）。
      <button
        type="button"
        style={{
          marginLeft: 10,
          background: "transparent",
          border: "1px solid var(--w-accent, #6cf)",
          color: "var(--w-accent, #6cf)",
          borderRadius: 6,
          padding: "3px 10px",
          cursor: "pointer",
        }}
        onClick={() => store.setView({ main: "body" })}
      >
        去人体库选择
      </button>
    </div>
  );
}
