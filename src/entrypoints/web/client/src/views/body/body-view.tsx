/**
 * 人体库页（v2.1-L1，线框 A.1/A.4/A.5 的最小可用切片）。
 *
 * 纯 REST 驱动：不进全局 reducer，列表/表单态留在组件本地（与工作室的数据加载同模式）。
 * 服务端是权威校验方，本组件只做即时反馈；坏人体在导入/新建时由服务端整单拒绝。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useBodyClient } from "./body-client-context.js";
import type { BodyLibraryEntryView, BodyReadinessView } from "../../../lib/body-client.js";
import styles from "./body-view.module.css";

interface Notice {
  kind: "error" | "info";
  text: string;
}

const TEMPLATES = [
  { id: "empty-body", label: "空人体（从零开始）" },
  { id: "builtin-body", label: "内置人体（七件套）" },
] as const;

export function BodyView() {
  const client = useBodyClient();
  const [bodies, setBodies] = useState<BodyLibraryEntryView[] | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [flight, setFlight] = useState<string | null>(null);
  const [templateId, setTemplateId] = useState<string>("empty-body");
  const [name, setName] = useState("");
  const [version, setVersion] = useState("0.1.0");
  const [readiness, setReadiness] = useState<Record<string, BodyReadinessView>>({});
  const fileInput = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    const [list, binding] = await Promise.all([
      client.listBodies(),
      client.currentBinding(),
    ]);
    setBodies(list.bodies);
    setCurrent(binding.body);
  }, [client]);

  useEffect(() => {
    refresh().catch((error: unknown) =>
      setNotice({ kind: "error", text: error instanceof Error ? error.message : String(error) }),
    );
  }, [refresh]);

  async function run(label: string, action: () => Promise<void>) {
    setFlight(label);
    setNotice(null);
    try {
      await action();
      await refresh();
    } catch (error) {
      setNotice({ kind: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setFlight(null);
    }
  }

  async function createBody() {
    if (!name.trim()) {
      setNotice({ kind: "error", text: "人体名不能为空" });
      return;
    }
    await run("create", async () => {
      await client.createFromTemplate(templateId, name.trim(), version.trim());
    });
  }

  async function bind(ref: string) {
    await run(`bind:${ref}`, async () => {
      await client.bind(ref);
      setNotice({ kind: "info", text: `已绑定 ${ref}；重新装载后该工作区按此人体运行` });
    });
  }

  async function exportBody(ref: string) {
    await run(`export:${ref}`, async () => {
      const blob = await client.exportArchive(ref);
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${ref}.warpbody`;
      anchor.click();
      URL.revokeObjectURL(url);
    });
  }

  async function checkReadiness(ref: string) {
    await run(`ready:${ref}`, async () => {
      const result = await client.readiness(ref);
      setReadiness((prev) => ({ ...prev, [ref]: result }));
    });
  }

  async function importArchive(file: File) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    await run("import", async () => {
      const stored = await client.importArchive(bytes);
      setNotice({ kind: "info", text: `已导入 ${stored.ref}` });
    });
    if (fileInput.current) fileInput.current.value = "";
  }

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <div>
          <h2 className={styles.title}>人体库</h2>
          <p className={styles.subtitle}>
            全局可复用的 agent 定义；工作区通过引用绑定，人体可以导出为 .warpbody 分享。
          </p>
        </div>
      </div>

      <section className={styles.current} aria-label="当前绑定">
        {current ? (
          <>
            当前工作区绑定：<span className={styles.currentRef}>{current}</span>
          </>
        ) : (
          <>
            当前工作区<strong>未绑定人体</strong>——从下方列表选择一个绑定，或从空人体开始创作。
          </>
        )}
      </section>

      {notice ? (
        <div
          className={`${styles.notice} ${
            notice.kind === "error" ? styles.noticeError : styles.noticeInfo
          }`}
          role="status"
        >
          {notice.text}
        </div>
      ) : null}

      <section aria-label="新建人体">
        <div className={styles.form}>
          <select
            className={styles.select}
            value={templateId}
            onChange={(event) => setTemplateId(event.target.value)}
            aria-label="模板"
          >
            {TEMPLATES.map((template) => (
              <option key={template.id} value={template.id}>
                {template.label}
              </option>
            ))}
          </select>
          <input
            className={styles.input}
            placeholder="人体名"
            value={name}
            onChange={(event) => setName(event.target.value)}
            aria-label="人体名"
          />
          <input
            className={styles.input}
            placeholder="版本"
            value={version}
            onChange={(event) => setVersion(event.target.value)}
            aria-label="版本"
          />
          <button
            type="button"
            className={`${styles.button} ${styles.buttonPrimary}`}
            disabled={flight !== null}
            onClick={() => void createBody()}
          >
            新建人体
          </button>
          <label className={styles.button}>
            导入 .warpbody
            <input
              ref={fileInput}
              type="file"
              accept=".warpbody,application/zip"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void importArchive(file);
              }}
            />
          </label>
        </div>
      </section>

      <section className={styles.list} aria-label="人体列表">
        {bodies === null ? (
          <div className={styles.empty}>加载中…</div>
        ) : bodies.length === 0 ? (
          <div className={styles.empty}>人体库为空，从模板新建或导入一个人体开始。</div>
        ) : (
          bodies.map((body) => (
            <article
              key={body.ref}
              className={`${styles.card} ${body.ref === current ? styles.cardBound : ""}`}
            >
              <span className={styles.ref}>
                {body.ref}
                {body.ref === current ? "（当前绑定）" : ""}
              </span>
              <span className={styles.meta}>
                主脉 {body.manifest.primaryMeridian} · 元神段 {body.manifest.spiritSegment}
              </span>
              <div className={styles.cardActions}>
                <button
                  type="button"
                  className={styles.button}
                  disabled={flight !== null || body.ref === current}
                  onClick={() => void bind(body.ref)}
                >
                  绑定到工作区
                </button>
                <button
                  type="button"
                  className={styles.button}
                  disabled={flight !== null}
                  onClick={() => void exportBody(body.ref)}
                >
                  导出
                </button>
                <button
                  type="button"
                  className={styles.button}
                  disabled={flight !== null}
                  onClick={() => void checkReadiness(body.ref)}
                >
                  检查凭证
                </button>
              </div>
              {readiness[body.ref] ? (
                <span className={styles.meta}>
                  {readiness[body.ref].missingProviders.length === 0
                    ? "凭证齐全"
                    : `缺少 provider 凭证：${readiness[body.ref].missingProviders.join(", ")}`}
                </span>
              ) : null}
            </article>
          ))
        )}
      </section>
    </div>
  );
}
