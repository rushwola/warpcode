/**
 * 装配树视图（β3 spec §8.3 从只读升级为可操作）：经络解剖图 + 三动作。
 *
 * 两个数据源刻意分工：
 *   - 挂载拓扑仍来自 debugQuery:assembly 快照（服务端以 kernel.listMounted() 的
 *     Effect label 重建），pluginLoaded/pluginUnloaded/pluginLoadError 帧只作脏信号，
 *     见到就重拉，客户端不乐观改拓扑——单一事实源纪律延续 β2；
 *   - 未挂载/禁用条目来自 REST 名录 GET /api/plugins（assembly.jsonc 是唯一含
 *     未挂载条目的真相源），与快照按插件名差集得到灰态 Mount 行。
 * 三动作（Reload/Unmount/Mount）的飞行态只存组件本地 Set，不进 reducer：投影帧
 * 才是结果真相，飞行态只是按钮禁用信号，刷新丢失也无业务含义。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import type { AssemblySnapshot } from "../lib/contract.js";
import type { AssemblyEntryView } from "../../lib/plugin-files-client.js";
import { useFilesClient } from "./studio/studio-client-context.js";
import styles from "./assembly-view.module.css";

/** 找 tail 中最近一次装配变更帧的 seq，作为重拉快照的脏信号。 */
function latestPluginChangeSeq(tail: Array<{ seq: number; event: string }>): number {
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const event = tail[i].event;
    if (event === "pluginLoaded" || event === "pluginUnloaded" || event === "pluginLoadError") {
      return tail[i].seq;
    }
  }
  return 0;
}

interface PluginSectionProps {
  plugin: AssemblySnapshot["plugins"][number];
  /** 该插件动作是否在飞行中（禁用全部按钮，防重复指令）。 */
  busy: boolean;
  onReload: (name: string) => void;
  onUnmount: (name: string) => void;
}

function PluginSection({ plugin, busy, onReload, onUnmount }: PluginSectionProps) {
  return (
    <details className={styles.plugin} open>
      <summary className={styles.pluginTitle}>
        <span className={styles.pluginName}>{plugin.name}</span>
        <span className={styles.pluginMeta}>{plugin.resourceCount} 资源</span>
        <span className={styles.actionRow}>
          <button
            type="button"
            className={styles.actionBtn}
            disabled={busy}
            onClick={(event) => {
              // summary 内点击默认折叠整段，动作按钮必须拦掉。
              event.preventDefault();
              event.stopPropagation();
              onReload(plugin.name);
            }}
          >
            Reload
          </button>
          <button
            type="button"
            className={styles.unmountBtn}
            disabled={busy}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onUnmount(plugin.name);
            }}
          >
            Unmount
          </button>
        </span>
      </summary>
      <div className={styles.grid}>
        <div>
          <h4>脏腑服务</h4>
          <ul className={styles.list}>
            {plugin.services.length === 0 ? <li className={styles.muted}>—</li> :
              plugin.services.map((name) => <li key={name} className={styles.mono}>{name}</li>)}
          </ul>
        </div>
        <div>
          <h4>经络</h4>
          <ul className={styles.list}>
            {plugin.meridians.length === 0 ? <li className={styles.muted}>—</li> :
              plugin.meridians.map((name) => <li key={name} className={styles.mono}>{name}</li>)}
          </ul>
        </div>
        <div>
          <h4>槽位段</h4>
          <ul className={styles.list}>
            {plugin.segments.length === 0 ? <li className={styles.muted}>—</li> :
              plugin.segments.map((segment, index) => (
                <li key={`${segment.meridian}.${segment.slot}-${index}`} className={styles.mono}>
                  {segment.meridian} / {segment.slot}
                  {segment.replaced ? <span className={styles.replaced}>替换</span> : null}
                </li>
              ))}
          </ul>
        </div>
        <div>
          <h4>针</h4>
          <ul className={styles.list}>
            {plugin.needles.length === 0 ? <li className={styles.muted}>—</li> :
              plugin.needles.map((needle, index) => (
                <li key={`${needle.meridian}.${needle.point}-${index}`} className={styles.mono}>
                  {needle.meridian} / {needle.point}
                </li>
              ))}
          </ul>
        </div>
        <div>
          <h4>总线订阅</h4>
          <ul className={styles.list}>
            {plugin.subscriptions.length === 0 ? <li className={styles.muted}>—</li> :
              plugin.subscriptions.map((name) => <li key={name} className={styles.mono}>{name}</li>)}
          </ul>
        </div>
        <div>
          <h4>Effect</h4>
          <ul className={styles.list}>
            {plugin.effects.length === 0 ? <li className={styles.muted}>—</li> :
              plugin.effects.map((effect, index) => (
                <li key={`${effect.label ?? "effect"}-${index}`} className={styles.mono}>
                  <span className={effect.settled ? styles.settled : styles.unsettled} />
                  {effect.label ?? "(匿名 effect)"}
                </li>
              ))}
          </ul>
        </div>
      </div>
    </details>
  );
}

/** 未挂载条目（名录有、快照无）：灰态单行，唯一动作 Mount。 */
function UnmountedRow({
  entry,
  busy,
  onMount,
}: {
  entry: AssemblyEntryView;
  busy: boolean;
  onMount: (name: string) => void;
}) {
  return (
    <div className={styles.unmountedPlugin} title={entry.enabled ? "未挂载" : "装配清单中被禁用，仍可手动 Mount"}>
      <span className={styles.pluginName}>{entry.name}</span>
      <span className={styles.pluginMeta}>
        {entry.kind === "builtin" ? "内置" : "file"}
        {entry.enabled ? "" : " · 已禁用"} · 未挂载
      </span>
      <span className={styles.actionRow}>
        <button type="button" className={styles.actionBtn} disabled={busy} onClick={() => onMount(entry.name)}>
          Mount
        </button>
      </span>
    </div>
  );
}

function MeridianTable({ assembly }: { assembly: AssemblySnapshot }) {
  return (
    <section className={styles.meridians}>
      <h3>经络总表</h3>
      <table className={styles.table}>
        <thead>
          <tr>
            <th>经络</th>
            <th>属主插件</th>
            <th>槽位</th>
            <th>针</th>
          </tr>
        </thead>
        <tbody>
          {assembly.meridians.map((meridian) => (
            <tr key={meridian.name}>
              <td className={styles.mono}>{meridian.name}</td>
              <td>{meridian.ownerPlugin}</td>
              <td className={styles.mono}>{meridian.slots.join(" → ") || "—"}</td>
              <td className={styles.mono}>
                {meridian.needles.length === 0
                  ? "—"
                  : meridian.needles
                      .map((needle) => `${needle.point}(${needle.plugin}·${needle.kind})`)
                      .join("，")}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

/** turn-runner 卸载前需要显式确认的插件名（驱动卸载后 turn 不可用，spec §8.3）。 */
const TURN_RUNNER_NAME = "turn-runner";

export function AssemblyView() {
  const store = useStore();
  const state = useClientState(store);
  const filesClient = useFilesClient();
  const changeSeq = useMemo(() => latestPluginChangeSeq(state.tail), [state.tail]);
  const lastSeenSeq = useRef(0);

  // ── 本地 UI 态：REST 名录、飞行集合、turn-runner 卸载确认、名录错误条 ──
  const [directory, setDirectory] = useState<AssemblyEntryView[] | null>(null);
  const [flight, setFlight] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmUnmount, setConfirmUnmount] = useState<string | null>(null);
  const [directoryError, setDirectoryError] = useState<string | null>(null);

  // 脏信号驱动重拉：只在出现新的装配变更帧时触发，挂载期快照不重复请求。
  useEffect(() => {
    if (changeSeq > 0 && changeSeq !== lastSeenSeq.current) {
      lastSeenSeq.current = changeSeq;
      void store.refreshAssembly();
    }
  }, [changeSeq, store]);

  // 名录拉取一次即可：挂载/卸载不改 assembly.jsonc，脚手架/删除在工作室各自刷新。
  useEffect(() => {
    let cancelled = false;
    void filesClient
      .listAssembly()
      .then((entries) => {
        if (!cancelled) setDirectory(entries);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setDirectoryError(caught instanceof Error ? caught.message : String(caught));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [filesClient]);

  /** 飞行态骨架：按插件名登记，结束后摘除；动作结果一律等投影帧对账。 */
  async function runAction(name: string, task: () => Promise<void>): Promise<void> {
    setFlight((prev) => new Set(prev).add(name));
    try {
      await task();
    } finally {
      setFlight((prev) => {
        const next = new Set(prev);
        next.delete(name);
        return next;
      });
    }
  }

  function handleReload(name: string): void {
    setConfirmUnmount(null);
    void runAction(name, () => store.reloadPlugin(name));
  }

  function handleUnmount(name: string): void {
    // 驱动卸载会让 turn 回路停摆：机制不拦截，但 UI 必须给一次显式确认。
    if (name === TURN_RUNNER_NAME && confirmUnmount !== name) {
      setConfirmUnmount(name);
      return;
    }
    setConfirmUnmount(null);
    void runAction(name, () => store.unmountPlugin(name));
  }

  function handleMount(name: string): void {
    // 信任问句走既有权限卡回路，本方法只投递指令。
    void runAction(name, () => store.mountPlugin(name));
  }

  if (!state.observabilityAvailable) {
    return (
      <div className={styles.empty}>
        观测人体未装载
        <p>装配拓扑由 observability 的 debug 脏腑提供，缺席时无法生成解剖图。</p>
      </div>
    );
  }
  if (!state.assembly) {
    return <div className={styles.empty}>装配快照加载中…</div>;
  }

  const assembly = state.assembly;
  const mountedNames = new Set(assembly.plugins.map((plugin) => plugin.name));
  const unmountedEntries = (directory ?? []).filter((entry) => !mountedNames.has(entry.name));

  return (
    <div className={styles.view}>
      <header className={styles.header}>
        <h2>装配树</h2>
        <span className={styles.generatedAt}>
          快照时间 {new Date(assembly.generatedAt).toLocaleTimeString()} · {assembly.plugins.length} 插件 /{" "}
          {assembly.meridians.length} 经络
        </span>
      </header>

      {directoryError ? (
        <p className={styles.directoryError} role="alert">
          装配名录读取失败：{directoryError}（未挂载条目暂不可见，已挂载拓扑不受影响）
        </p>
      ) : null}
      {confirmUnmount ? (
        <div className={styles.confirmBanner} role="alert">
          <span>
            卸载 {confirmUnmount} 后 turn 回路将不可用，直到重新 Mount。确认卸载？
          </span>
          <span className={styles.actionRow}>
            <button
              type="button"
              className={styles.unmountBtn}
              onClick={() => handleUnmount(confirmUnmount)}
            >
              确认卸载
            </button>
            <button type="button" className={styles.actionBtn} onClick={() => setConfirmUnmount(null)}>
              取消
            </button>
          </span>
        </div>
      ) : null}

      <div className={styles.scroll}>
        <section>
          <h3>插件解剖</h3>
          {assembly.plugins.map((plugin) => (
            <PluginSection
              key={plugin.name}
              plugin={plugin}
              busy={flight.has(plugin.name)}
              onReload={handleReload}
              onUnmount={handleUnmount}
            />
          ))}
          {unmountedEntries.length > 0 ? (
            <>
              <h3>未挂载条目</h3>
              {unmountedEntries.map((entry) => (
                <UnmountedRow
                  key={entry.ref}
                  entry={entry}
                  busy={flight.has(entry.name)}
                  onMount={handleMount}
                />
              ))}
            </>
          ) : null}
        </section>
        <MeridianTable assembly={assembly} />
      </div>
    </div>
  );
}
