/**
 * 装配画布（β4）：素材 → 经络目标 → bindings 草稿 → 校验 → 整体保存。
 *
 * 数据模型与图库解耦（spec §8.1）：当前实现用选择式接线（点素材 + 选目标 + 添加），
 * 拖拽是同模型上的交互增强，后续可在不改 store/指令的前提下叠加。
 * 客户端校验只做即时反馈，保存时服务端 validateProspective 是唯一权威。
 */
import { useEffect, useMemo, useState } from "react";
import { useStore } from "../../store-context.js";
import { useClientState } from "../../lib/use-store.js";
import { useFilesClient } from "../studio/studio-client-context.js";
import type { MaterialEntry } from "../../lib/contract.js";
import { computeBindingDiff, type CanvasBinding, type CanvasDraft, type CanvasMeridian } from "./binding-diff.js";
import { validateCanvasDraft, legalAcupoints, CODE_MERIDIAN_SLOTS } from "./canvas-validation.js";
import { BodyBindingBanner } from "../body/body-binding-banner.js";
import styles from "./canvas-view.module.css";

export function CanvasView() {
  const store = useStore();
  const state = useClientState(store);
  const filesClient = useFilesClient();

  const [draft, setDraft] = useState<CanvasDraft>({ plugins: [], meridians: [], bindings: [] });
  const [saved, setSaved] = useState<CanvasDraft>({ plugins: [], meridians: [], bindings: [] });
  const [selected, setSelected] = useState<MaterialEntry | null>(null);
  const [targetMeridian, setTargetMeridian] = useState("");
  const [targetPoint, setTargetPoint] = useState("");
  const [serviceKey, setServiceKey] = useState("");
  const [newMeridian, setNewMeridian] = useState("");
  const [notice, setNotice] = useState<{ kind: "error" | "info"; text: string } | null>(null);
  const [loaded, setLoaded] = useState(false);

  // 首挂载：拉素材目录与当前清单三段。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const requestId = `web-mat-${Date.now()}`;
        const [, manifest] = await Promise.all([
          store.queryMaterials(requestId),
          filesClient.readAssemblyManifest(),
        ]);
        if (cancelled) return;
        const initial: CanvasDraft = {
          plugins: manifest.plugins.map((p) => ({ ref: p.ref, ...(p.enabled ? {} : { enabled: false }) })),
          meridians: manifest.meridians as CanvasMeridian[],
          bindings: manifest.bindings as CanvasBinding[],
        };
        setDraft(initial);
        setSaved(structuredClone(initial));
        setLoaded(true);
      } catch (error) {
        if (!cancelled) setNotice({ kind: "error", text: error instanceof Error ? error.message : String(error) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [store, filesClient]);

  const issues = useMemo(() => validateCanvasDraft(draft), [draft]);
  const diff = useMemo(() => computeBindingDiff(saved, draft), [saved, draft]);

  function addMeridian() {
    const name = newMeridian.trim();
    if (!name) return;
    if (draft.meridians.some((m) => m.name === name) || name in CODE_MERIDIAN_SLOTS) {
      setNotice({ kind: "error", text: `经络名 "${name}" 已存在或被代码经络占用` });
      return;
    }
    setDraft((prev) => ({ ...prev, meridians: [...prev.meridians, { name, slots: ["gate"] }] }));
    setNewMeridian("");
    setTargetMeridian(name);
  }

  function addBinding() {
    if (!selected) {
      setNotice({ kind: "error", text: "先在左侧选择一个素材" });
      return;
    }
    let binding: CanvasBinding | null = null;
    if (selected.kind === "needle") {
      if (!targetMeridian || !targetPoint) {
        setNotice({ kind: "error", text: "针接线需要选择经络与穴道" });
        return;
      }
      binding = {
        type: "needle",
        plugin: selected.plugin,
        export: selected.export,
        meridian: targetMeridian,
        point: targetPoint,
        kind: selected.needleKind ?? "observe",
      };
    } else if (selected.kind === "segment") {
      if (!targetMeridian || !targetPoint) {
        setNotice({ kind: "error", text: "段体接线需要选择经络与槽位" });
        return;
      }
      binding = {
        type: "segment",
        plugin: selected.plugin,
        export: selected.export,
        meridian: targetMeridian,
        slot: targetPoint,
      };
    } else {
      const key = serviceKey.trim() || selected.export;
      binding = { type: "service", plugin: selected.plugin, export: selected.export, key };
    }
    setDraft((prev) => ({ ...prev, bindings: [...prev.bindings, binding as CanvasBinding] }));
  }

  function removeBinding(index: number) {
    setDraft((prev) => ({ ...prev, bindings: prev.bindings.filter((_, i) => i !== index) }));
  }

  async function save() {
    try {
      await store.saveAssembly({
        plugins: draft.plugins,
        meridians: draft.meridians,
        bindings: draft.bindings,
      });
      setSaved(structuredClone(draft));
      setNotice({ kind: "info", text: "已保存并全量重装载" });
    } catch (error) {
      setNotice({ kind: "error", text: error instanceof Error ? error.message : String(error) });
    }
  }

  // 经络 → 可选目标：代码经络用常量表，配置经络用草稿声明。
  const allMeridians = useMemo(() => {
    const map = new Map<string, readonly string[]>();
    for (const [name, slots] of Object.entries(CODE_MERIDIAN_SLOTS)) map.set(name, slots);
    for (const meridian of draft.meridians) map.set(meridian.name, meridian.slots);
    return [...map.entries()].map(([name, slots]) => ({ name, slots }));
  }, [draft.meridians]);

  const currentSlots = allMeridians.find((m) => m.name === targetMeridian)?.slots ?? [];
  const currentPoints =
    selected?.kind === "needle" ? legalAcupoints(currentSlots) : [...currentSlots];

  return (
    <div className={styles.canvasShell}>
      <BodyBindingBanner />
      <aside className={styles.materialsPanel} aria-label="素材面板">
        <h3 className={styles.panelTitle}>素材（已挂载插件的命名原语）</h3>
        {state.materials.length === 0 ? (
          <p className={styles.emptyHint}>暂无素材：先在「部件」里挂载带命名导出的插件</p>
        ) : (
          state.materials.map((material) => (
            <button
              key={`${material.plugin}/${material.export}`}
              type="button"
              className={
                selected?.export === material.export && selected?.plugin === material.plugin
                  ? `${styles.materialRow} ${styles.materialRowSelected}`
                  : styles.materialRow
              }
              onClick={() => {
                setSelected(material);
                setNotice(null);
              }}
            >
              <span>{material.title}</span>
              <span className={styles.materialMeta}>
                {material.kind} · {material.plugin}/{material.export}
              </span>
            </button>
          ))
        )}
      </aside>

      <section className={styles.canvasMain}>
        <h3 className={styles.panelTitle}>经络与接线</h3>
        <div className={styles.addMeridian}>
          <input
            aria-label="新经络名"
            value={newMeridian}
            placeholder="新配置态经络名"
            onChange={(event) => setNewMeridian(event.target.value)}
          />
          <button type="button" className={styles.bindBtn} onClick={addMeridian}>
            新建经络
          </button>
        </div>

        {allMeridians.map((meridian) => (
          <div key={meridian.name} className={styles.meridianCard}>
            <div className={styles.meridianHeader}>
              <span className={styles.meridianName}>{meridian.name}</span>
              <span className={styles.materialMeta}>槽位：{meridian.slots.join(", ")}</span>
            </div>
            {draft.bindings
              .map((binding, index) => ({ binding, index }))
              .filter(
                ({ binding }) =>
                  binding.type !== "service" && binding.meridian === meridian.name,
              )
              .map(({ binding, index }) => (
                <div key={index} className={styles.slotRow}>
                  <span className={styles.chip}>
                    {binding.type === "needle"
                      ? `针 ${binding.point} ← ${binding.plugin}/${binding.export}`
                      : binding.type === "segment"
                        ? `段 ${binding.slot} ← ${binding.plugin}/${binding.export}`
                        : `脏腑 ${binding.key} ← ${binding.plugin}/${binding.export}`}
                    <button type="button" aria-label={`移除接线 ${index}`} onClick={() => removeBinding(index)}>
                      ×
                    </button>
                  </span>
                </div>
              ))}
          </div>
        ))}

        {draft.bindings.some((b) => b.type === "service") ? (
          <div className={styles.meridianCard}>
            <div className={styles.meridianHeader}>
              <span className={styles.meridianName}>脏腑接线</span>
            </div>
            {draft.bindings
              .map((binding, index) => ({ binding, index }))
              .filter(({ binding }) => binding.type === "service")
              .map(({ binding, index }) => (
                <div key={index} className={styles.slotRow}>
                  <span className={styles.chip}>
                    {`脏腑 ${binding.type === "service" ? binding.key : ""} ← ${binding.plugin}/${binding.export}`}
                    <button type="button" aria-label={`移除接线 ${index}`} onClick={() => removeBinding(index)}>
                      ×
                    </button>
                  </span>
                </div>
              ))}
          </div>
        ) : null}

        {selected ? (
          <div className={styles.meridianCard}>
            <h4 className={styles.panelTitle}>
              接线：{selected.title}（{selected.kind}）
            </h4>
            {selected.kind !== "service" ? (
              <>
                <label>
                  经络
                  <select value={targetMeridian} onChange={(e) => setTargetMeridian(e.target.value)}>
                    <option value="">选择经络</option>
                    {allMeridians.map((m) => (
                      <option key={m.name} value={m.name}>
                        {m.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {selected.kind === "needle" ? "穴道" : "槽位"}
                  <select value={targetPoint} onChange={(e) => setTargetPoint(e.target.value)}>
                    <option value="">选择{selected.kind === "needle" ? "穴道" : "槽位"}</option>
                    {currentPoints.map((point) => (
                      <option key={point} value={point}>
                        {point}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            ) : (
              <label>
                脏腑 key
                <input value={serviceKey} placeholder={selected.export} onChange={(e) => setServiceKey(e.target.value)} />
              </label>
            )}
            <button type="button" className={styles.bindBtn} onClick={addBinding}>
              添加接线
            </button>
          </div>
        ) : (
          <p className={styles.emptyHint}>从左侧选一个素材开始接线</p>
        )}

        {issues.length > 0 ? (
          <div className={styles.issueList} aria-label="校验问题">
            {issues.map((issue, i) => (
              <div key={i} className={styles.issueRow}>
                {issue.path} [{issue.code}]：{issue.message}
              </div>
            ))}
          </div>
        ) : null}

        {notice ? (
          <p role={notice.kind === "error" ? "alert" : "status"} className={styles.materialMeta}>
            {notice.text}
          </p>
        ) : null}

        <div className={styles.diffBar}>
          <span className={styles.materialMeta}>
            {diff.dirty
              ? `+${diff.addedBindings.length} 接线 / -${diff.removedBindings.length} 接线，${diff.addedMeridians.length} 新经络`
              : "无改动"}
          </span>
          <button
            type="button"
            className={styles.saveBtn}
            disabled={!loaded || !diff.dirty || issues.length > 0}
            onClick={() => void save()}
          >
            保存并重装载
          </button>
        </div>
      </section>
    </div>
  );
}
