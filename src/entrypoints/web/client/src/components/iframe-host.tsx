/**
 * 插件 client 半的沙箱 iframe 宿主（β3 spec §7.2）。
 *
 * 数据源是 reducer 折叠的 state.clientPlugins（偏差 1：客户端自持表，observability 零改动）：
 * 一个条目渲染一张卡片，卡片 = 头部（插件名 + 信任态徽标）+ 一个 sandbox iframe。
 *
 * 安全关键事实（任何重构都不能破坏）：
 *   - sandbox 字面量只允许 "allow-scripts"，显式不给 allow-same-origin——iframe 文档
 *         因此获得 opaque origin，无 localStorage/cookie/同源 fetch 资格；
 *   - src 直连构件路由，?hash= 做缓存破坏、?frameId= 下发不可自造的身份；
 *   - 插件 UI 与宿主的全部通信走 UiBridgeHost 的 postMessage 窄桥，本组件不直接转发任何能力。
 *
 * 生命周期：React key 含 artifactHash，改码重建导致 hash 变化时整卡 remount——
 * 新 iframe 新一代 frameId，旧登记在 effect cleanup 摘除，浏览器整体加载新构件。
 */
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type Context,
} from "react";
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import { UiBridgeHost } from "../lib/ui-bridge-host.js";
import type { ClientPluginEntry } from "../lib/state.js";
import { useFilesClient } from "../views/studio/studio-client-context.js";
import type { PluginFilesClient } from "../../lib/plugin-files-client.js";
import styles from "./iframe-host.module.css";

/**
 * 桥宿主注入缝。App 持有长生命周期实例经此下发；初始为 null 是因为实例在 effect 里
 * 创建（StrictMode 模拟卸载时要能 dispose 重建），卡片 effect 对 null 做跳过处理。
 */
export const BridgeHostContext: Context<UiBridgeHost | null> =
  createContext<UiBridgeHost | null>(null);

/** 拼 iframe src：构件 URL 恒带 hash 缓存破坏参数，frameId 作为第二个查询参数追加。 */
function buildArtifactSrc(
  client: PluginFilesClient,
  entry: ClientPluginEntry,
  frameId: string,
): string {
  const base = client.clientArtifactUrl(entry.name, entry.client.artifactHash);
  return `${base}${base.includes("?") ? "&" : "?"}frameId=${encodeURIComponent(frameId)}`;
}

/** 单个插件 client 半的沙箱卡片。 */
function PluginIframeCard({
  entry,
  host,
  filesClient,
}: {
  entry: ClientPluginEntry;
  host: UiBridgeHost | null;
  filesClient: PluginFilesClient;
}) {
  // 一代卡片一个 frameId：空依赖随组件实例生灭；hash 变化由外层 key 触发整卡 remount，
  // 新实例自然获得新 id，不需要也不应该在渲染期"更新"身份。
  const frameId = useMemo(() => `warpcode-frame-${crypto.randomUUID()}`, []);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const src = buildArtifactSrc(filesClient, entry, frameId);

  // 挂载后把 contentWindow 登记进桥宿主；卸载/换世代时摘除。
  // host 为 null（App 首个 effect 尚未提交）时跳过，host 就绪后 effect 重跑补登记。
  useEffect(() => {
    const contentWindow = iframeRef.current?.contentWindow ?? null;
    if (!host || !contentWindow) return;
    host.register(frameId, entry.name, contentWindow);
    return () => host.unregister(frameId);
  }, [host, frameId, entry.name]);

  return (
    <section className={styles.card} data-plugin-frame={entry.name}>
      <header className={styles.cardHeader}>
        <span className={styles.cardTitle} title={entry.ref}>
          {entry.name}
        </span>
        {/* 能进 clientPlugins 表即说明 pluginLoaded 已送达，而装载必经信任门：
            徽标表达的是"本代构件的联合 hash 已通过信任校验"这一事实，无独立信任状态源。 */}
        <span
          className={styles.trustBadge}
          title="client 半已通过联合信任 hash 校验"
        >
          已信任
        </span>
      </header>
      <iframe
        ref={iframeRef}
        title={`${entry.name} 的 client 半沙箱`}
        src={src}
        sandbox="allow-scripts"
        className={styles.frame}
      />
    </section>
  );
}

/** 抽屉「插件」tab 的整面：clientPlugins 为空时给工作室引导空态。 */
export function IframeHost() {
  const store = useStore();
  const host = useContext(BridgeHostContext);
  const filesClient = useFilesClient();
  const { clientPlugins } = useClientState(store);
  const entries = Object.values(clientPlugins);

  if (entries.length === 0) {
    return (
      <p className={styles.empty}>
        没有带 client 半的已装载插件。
        <br />
        在部件工作室用 needle-client 模板脚手架，构建并装载后，其浏览器 UI
        会以沙箱 iframe 出现在这里。
      </p>
    );
  }

  return (
    <div className={styles.host}>
      {entries.map((entry) => (
        <PluginIframeCard
          key={`${entry.name}@${entry.client.artifactHash}`}
          entry={entry}
          host={host}
          filesClient={filesClient}
        />
      ))}
    </div>
  );
}
