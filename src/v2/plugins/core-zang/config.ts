/**
 * config 脏腑（α2 最小实现）：namespace 二维读写 + mtime 轮询热重载。
 *
 * 不搬运 v0.21 的多 provider 合并/schema 校验那套配置系统；这里只管
 * `.warpcode/warpcode.jsonc` 里 `{ <namespace>: { <key>: value } }` 形状的字面值。
 * 写操作走 jsonc-parser 的 AST 级 patch 以保留注释；读用容错 parse，语法错误 loud fail。
 *
 * 热重载刻意用 mtime 轮询而非 fs.watch（stage §2.2 非目标）：实现简单、跨平台一致，
 * 500ms 的延迟对配置场景可接受。自己 set 引起的 mtime 变化要记账抑制，避免回声。
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { applyEdits, modify, parse, printParseErrorCode } from "jsonc-parser";
import type { ParseError } from "jsonc-parser";

import type { ProjectionBus } from "../../contract/events.js";
import type { ServiceFactory } from "../../kernel/index.js";

/** 配置值：namespace → key → 任意 JSON 字面值。 */
export type ConfigData = Record<string, Record<string, unknown>>;

export interface ConfigZang {
  get(ns: string, key: string): unknown;
  getAll(ns: string): Record<string, unknown>;
  set(ns: string, key: string, value: unknown): void;
  /**
   * 当前配置里的全部 namespace（β3）：运行时设置页先列分区再按区拉取值，
   * 没有专用投影事件存储这份名单，故经 configNamespaces 指令现查。
   */
  namespaces(): string[];
}

export interface ConfigZangOptions {
  root: string;
  /** 轮询间隔；测试可调小或配合 fake timer。默认 500ms。 */
  pollIntervalMs?: number;
}

/** 容错解析 JSONC；任何语法错误都转成带行列号的普通 Error（v2 不依赖 v1 WarpcodeError）。 */
function parseJsonc(text: string, sourceLabel: string): ConfigData {
  const errors: ParseError[] = [];
  const parsed = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const details = errors
      .map((e) => {
        // ParseError 只给 offset，自己数换行定位行列。
        let line = 1;
        let column = 1;
        for (let i = 0; i < e.offset && i < text.length; i++) {
          if (text[i] === "\n") {
            line++;
            column = 1;
          } else {
            column++;
          }
        }
        return `  - ${sourceLabel}:${line}:${column}: ${printParseErrorCode(e.error)}`;
      })
      .join("\n");
    throw new Error(`配置文件 JSONC 语法错误：\n${details}`);
  }
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`配置文件顶层必须是对象（namespace 映射），见 ${sourceLabel}`);
  }
  return parsed as ConfigData;
}

export function createConfigZang(options: ConfigZangOptions): ServiceFactory<ConfigZang> {
  const interval = options.pollIntervalMs ?? 500;
  const file = join(options.root, ".warpcode", "warpcode.jsonc");

  return (c) => {
    const projection = c.zang.projection as ProjectionBus;
    const logger = c.logger;
    let data: ConfigData = {};
    // 最近一次已知的 mtime（不存在记 0）。轮询靠它区分"外部变更"与"自己写入"。
    let lastMtimeMs = 0;

    /** 从磁盘重读；文件缺失按空配置处理。返回当前 mtime。 */
    const reload = (): number => {
      if (!existsSync(file)) {
        data = {};
        return 0;
      }
      const text = readFileSync(file, "utf8");
      data = parseJsonc(text, file);
      return statSync(file).mtimeMs;
    };

    lastMtimeMs = reload();

    const timer = setInterval(() => {
      let currentMtime = 0;
      try {
        currentMtime = existsSync(file) ? statSync(file).mtimeMs : 0;
      } catch {
        // stat 临时失败（权限/竞态）不冒泡：配置轮询不能打断 turn，下一轮再试。
        return;
      }
      if (currentMtime === lastMtimeMs) return;

      const previous = data;
      try {
        lastMtimeMs = reload();
      } catch (error) {
        // 外部写入了坏配置：保留旧 data 继续服务，经 logger 告警（投影事件表暂无
        // 通用配置错误事件，不复用语义不符的 pluginLoadError）。
        logger.warn(
          `warpcode.jsonc 热重载失败，继续使用旧配置：${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        return;
      }
      // 只对内容真正变化的 namespace 发 configChanged。
      for (const ns of new Set([...Object.keys(previous), ...Object.keys(data)])) {
        if (JSON.stringify(previous[ns] ?? {}) !== JSON.stringify(data[ns] ?? {})) {
          projection.emit("configChanged", { namespace: ns });
        }
      }
    }, interval);
    // 不阻止进程自然退出（测试进程 / REPL 空闲时不被这个定时器挂住）。
    timer.unref?.();

    return {
      get(ns, key) {
        return data[ns]?.[key];
      },
      getAll(ns) {
        return { ...(data[ns] ?? {}) };
      },
      namespaces() {
        // data 在轮询 reload 时整体替换，Object.keys 永远反映最近一次磁盘状态。
        return Object.keys(data);
      },
      set(ns, key, value) {
        // 文件不存在时从空对象起步，modify 会自动创建整条 namespace/key 路径。
        const existing = existsSync(file) ? readFileSync(file, "utf8") : "{}";
        const edits = modify(existing, [ns, key], value, {
          formattingOptions: { insertSpaces: true, tabSize: 2, eol: "\n" },
        });
        const updated = applyEdits(existing, edits);
        // 写前先验证产物可解析，避免把坏配置落盘。
        parseJsonc(updated, file);

        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, updated, "utf8");
        // 立即把 mtime 记账成新值，抑制下一轮轮询把自己的写入当外部变更回声。
        lastMtimeMs = statSync(file).mtimeMs;
        data = parseJsonc(updated, file);
        projection.emit("configChanged", { namespace: ns });
      },
      // 具体实现的生命周期钩子（不进窄接口），插件 index 经 dispose 选项调用。
      dispose() {
        clearInterval(timer);
      },
    };
  };
}
