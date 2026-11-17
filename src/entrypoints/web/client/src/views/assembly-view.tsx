/**
 * 装配树全屏只读视图（spec §8.3）：经络解剖图。
 *
 * 拓扑来自 debugQuery:assembly 快照（服务端以 kernel.listMounted() 的 Effect label 重建，
 * 插件事件载荷本身不带属主）。pluginLoaded/pluginUnloaded 帧只作"脏信号"：
 * 见到就重拉快照，不尝试在客户端增量改拓扑——单一事实源永远在服务端。
 * 本视图零动作按钮（spec 硬性要求），折叠用原生 details，不产生任何指令外的副作用。
 */
import { useEffect, useMemo, useRef } from "react";
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import type { AssemblySnapshot } from "../lib/contract.js";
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

function PluginSection({ plugin }: { plugin: AssemblySnapshot["plugins"][number] }) {
  return (
    <details className={styles.plugin} open>
      <summary className={styles.pluginTitle}>
        <span className={styles.pluginName}>{plugin.name}</span>
        <span className={styles.pluginMeta}>{plugin.resourceCount} 资源</span>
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

export function AssemblyView() {
  const store = useStore();
  const state = useClientState(store);
  const changeSeq = useMemo(() => latestPluginChangeSeq(state.tail), [state.tail]);
  const lastSeenSeq = useRef(0);

  // 脏信号驱动重拉：只在出现新的装配变更帧时触发，挂载期快照不重复请求。
  useEffect(() => {
    if (changeSeq > 0 && changeSeq !== lastSeenSeq.current) {
      lastSeenSeq.current = changeSeq;
      void store.refreshAssembly();
    }
  }, [changeSeq, store]);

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
  return (
    <div className={styles.view}>
      <header className={styles.header}>
        <h2>装配树（只读）</h2>
        <span className={styles.generatedAt}>
          快照时间 {new Date(assembly.generatedAt).toLocaleTimeString()} · {assembly.plugins.length} 插件 /{" "}
          {assembly.meridians.length} 经络
        </span>
      </header>

      <div className={styles.scroll}>
        <section>
          <h3>插件解剖</h3>
          {assembly.plugins.map((plugin) => (
            <PluginSection key={plugin.name} plugin={plugin} />
          ))}
        </section>
        <MeridianTable assembly={assembly} />
      </div>
    </div>
  );
}
