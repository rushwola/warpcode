/**
 * 设置弹窗第二分区：运行时配置（β3 M4，spec §8.4）。
 *
 * 与外观分区的根本差异（标题下的 hint 也明说）：外观是本机浏览器 localStorage 事实，
 * 本分区的真相在服务端 config 脏腑——
 *   - 读：configNamespaces 枚举 → 逐 namespace 发 configGet，配对 configResult 回程；
 *   - 写：无应答 configSet 单向指令，服务端落盘后广播 configChanged 投影帧，
 *     本组件按尾帧 seq 信号重拉该 namespace 对账，本地不乐观推断服务端状态；
 *   - 只缓存拉回的值与文本草稿在组件本地，不进 ClientStore/reducer：弹窗重开重新拉取即真相。
 * 原始类型（string/number/boolean）给原生控件即时生效；对象/数组/null 不可信手改，
 * 只给只读 JSON 预览——结构化写面留给配置文件本身，弹窗不做 JSON 编辑器。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../store-context.js";
import { useClientState } from "../lib/use-store.js";
import styles from "./settings-modal.module.css";

/** 尾帧中最近一次 configChanged 的 seq 与 namespace；没有过帧时 seq=0。 */
function latestConfigChange(
  tail: ReadonlyArray<{ seq: number; event: string; payload: unknown }>,
): { seq: number; namespace: string } {
  for (let i = tail.length - 1; i >= 0; i -= 1) {
    const row = tail[i];
    if (row.event !== "configChanged") continue;
    const namespace = (row.payload as { namespace?: unknown } | null)?.namespace;
    if (typeof namespace === "string") return { seq: row.seq, namespace };
  }
  return { seq: 0, namespace: "" };
}

/** 数字解析错误的本地键；与控件 aria-describedby 共用同一命名。 */
function errorKey(namespace: string, key: string): string {
  return `runtime-cfg-error-${namespace}-${key}`;
}

export function RuntimeConfigSection() {
  const store = useStore();
  const state = useClientState(store);

  // ── 组件本地态：弹窗打开才挂载，关闭即丢弃，不污染全局 store ──
  const [namespaces, setNamespaces] = useState<string[] | null>(null);
  const [values, setValues] = useState<Record<string, Record<string, unknown>>>({});
  /** 文本/数字控件的字符串草稿：数字允许临时空串等非法中间态，解析失败只提示不发指令。 */
  const [drafts, setDrafts] = useState<Record<string, Record<string, string>>>({});
  const [numberErrors, setNumberErrors] = useState<Record<string, string>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  const seenChangeSeq = useRef(0);

  /** 把一组服务端值铺成控件草稿：只有 string/number 需要字符串形态。 */
  function toDraftRecord(record: Record<string, unknown>): Record<string, string> {
    const draft: Record<string, string> = {};
    for (const [key, value] of Object.entries(record)) {
      if (typeof value === "string" || typeof value === "number") draft[key] = String(value);
    }
    return draft;
  }

  /** 首挂载全量拉取；StrictMode 双调用下 cancelled 保证旧回程不覆盖新状态。 */
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const names = await store.configNamespaces();
        const pairs = await Promise.all(
          names.map(async (namespace) => {
            const record = await store.getConfig(namespace);
            return [namespace, record] as const;
          }),
        );
        if (cancelled) return;
        const nextValues: Record<string, Record<string, unknown>> = {};
        const nextDrafts: Record<string, Record<string, string>> = {};
        for (const [namespace, record] of pairs) {
          nextValues[namespace] = record;
          nextDrafts[namespace] = toDraftRecord(record);
        }
        setNamespaces(names);
        setValues(nextValues);
        setDrafts(nextDrafts);
        setLoadError(null);
      } catch (caught) {
        if (!cancelled) setLoadError(caught instanceof Error ? caught.message : String(caught));
      }
    })();
    return () => {
      cancelled = true;
    };
    // store 是 context 单例，挂载期稳定；显式空依赖表只在弹窗挂载时拉一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** configChanged 尾帧信号：见到新 seq 就只重拉对应 namespace，不做全量刷新。 */
  const change = useMemo(() => latestConfigChange(state.tail), [state.tail]);
  useEffect(() => {
    if (change.seq === 0 || change.seq <= seenChangeSeq.current) return;
    seenChangeSeq.current = change.seq;
    const namespace = change.namespace;
    void (async () => {
      try {
        const record = await store.getConfig(namespace);
        setValues((prev) => ({ ...prev, [namespace]: record }));
        setDrafts((prev) => ({ ...prev, [namespace]: toDraftRecord(record) }));
      } catch {
        // 信号驱动的后台对账失败不打断界面：下一帧或重开弹窗会再拉，错误不刷屏。
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [change]);

  /** 布尔值即时下发；回执到达前复选框以服务端旧值为准，不做乐观勾选。 */
  function applyBoolean(namespace: string, key: string, checked: boolean): void {
    void store.setConfig(namespace, key, checked);
  }

  /** 文本/数字改动：先更新本地草稿保证输入跟手，再按原值类型解析后下发。 */
  function applyTextual(namespace: string, key: string, raw: string, original: unknown): void {
    setDrafts((prev) => ({
      ...prev,
      [namespace]: { ...(prev[namespace] ?? {}), [key]: raw },
    }));
    if (typeof original === "number") {
      // 不接受空串/NaN：保住 number 字段的类型纪律，错误就地提示，不发坏指令。
      if (raw.trim() === "" || Number.isNaN(Number(raw))) {
        setNumberErrors((prev) => ({ ...prev, [errorKey(namespace, key)]: "请输入数字" }));
        return;
      }
      setNumberErrors((prev) => {
        const next = { ...prev };
        delete next[errorKey(namespace, key)];
        return next;
      });
      void store.setConfig(namespace, key, Number(raw));
      return;
    }
    void store.setConfig(namespace, key, raw);
  }

  const inputId = (namespace: string, key: string) => `runtime-cfg-${namespace}-${key}`;

  return (
    <section className={styles.section}>
      <h2 className={styles.sectionTitle}>运行时配置</h2>
      <p className={styles.hint}>
        数据归属服务端 config 脏腑：改动经 configSet 指令落盘，服务端广播 configChanged
        后自动重拉对账；与上方外观设置不同，这里不写本机浏览器存储。
      </p>

      {loadError ? (
        <p className={styles.configError} role="alert">
          运行时配置读取失败：{loadError}
        </p>
      ) : null}

      {namespaces === null ? (
        <p className={styles.hint}>运行时配置加载中…</p>
      ) : namespaces.length === 0 ? (
        <p className={styles.hint}>当前没有可配置的 namespace。</p>
      ) : (
        namespaces.map((namespace) => (
          <div key={namespace} className={styles.configGroup}>
            <h3 className={styles.configNamespace}>{namespace}</h3>
            {Object.entries(values[namespace] ?? {}).map(([key, value]) => {
              const id = inputId(namespace, key);
              const errorId = errorKey(namespace, key);
              const errorText = numberErrors[errorId];
              return (
                <div key={key} className={styles.configRow}>
                  <label className={styles.configKey} htmlFor={id}>
                    {key}
                  </label>
                  <div className={styles.configControl}>
                    {typeof value === "boolean" ? (
                      <input
                        id={id}
                        type="checkbox"
                        checked={value}
                        onChange={(event) => applyBoolean(namespace, key, event.target.checked)}
                      />
                    ) : typeof value === "number" || typeof value === "string" ? (
                      <>
                        <input
                          id={id}
                          className={styles.configInput}
                          type="text"
                          inputMode={typeof value === "number" ? "decimal" : undefined}
                          value={drafts[namespace]?.[key] ?? ""}
                          aria-invalid={errorText ? true : undefined}
                          aria-describedby={errorText ? errorId : undefined}
                          onChange={(event) =>
                            applyTextual(namespace, key, event.target.value, value)
                          }
                        />
                        {errorText ? (
                          <span id={errorId} className={styles.configError} role="alert">
                            {errorText}
                          </span>
                        ) : null}
                      </>
                    ) : (
                      // 复杂值只读：结构化编辑应交还配置文件，弹窗不承担 JSON 写面。
                      <pre className={styles.configComplex}>{JSON.stringify(value, null, 2)}</pre>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        ))
      )}
    </section>
  );
}
