/**
 * file-sink 单测：JSONL 追加、尺寸轮转、旧文件尺寸继承、失败隔离。
 *
 * 关键纪律（spec §5.2）：写盘在回调链里异步排队，任何 fs 异常只能转 onError，
 * write() 本身永不抛——"磁盘满/目录只读不能让 turn 失败"。
 */
import { chmodSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFileSink } from "../../../src/v2/plugins/observability/sinks/file-sink.js";
import type { LogEntry } from "../../../src/v2/plugins/observability/types.js";
import { makeTmpWorkspace, type TmpWorkspace } from "../support/tmp-workspace.js";

/** 排空回调链：链上回调全是同步 fs 操作，一个 macrotask 足够全部落盘。 */
async function drain(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function entry(message: string, level: LogEntry["level"] = "info"): LogEntry {
  return { level, message, ts: 1700000000000 };
}

/** 读日志文件并按 JSONL 拆成条目数组。 */
function readJsonl(file: string): LogEntry[] {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as LogEntry);
}

describe("v2 observability file-sink", () => {
  // 每个用例独立工作区：cleanup 会整树删除根目录，describe 级夹具会让后续用例 ENOENT。
  let ws: TmpWorkspace;
  beforeEach(() => {
    ws = makeTmpWorkspace();
  });
  afterEach(() => ws.cleanup());

  it("条目以 JSONL 追加到 <root>/.warpcode/logs/warpcode.log，目录惰性创建", () => {
    const onError = vi.fn();
    const sink = createFileSink({ root: ws.dir, onError });

    expect(existsSync(ws.path(".warpcode", "logs"))).toBe(false);

    sink.write(entry("第一条"));
    sink.write(entry("第二条", "warn"));

    return drain().then(() => {
      const file = ws.path(".warpcode", "logs", "warpcode.log");
      expect(existsSync(file)).toBe(true);
      expect(readJsonl(file).map((e) => e.message)).toEqual(["第一条", "第二条"]);
      expect(onError).not.toHaveBeenCalled();
    });
  });

  it("超尺寸滚动：保留 active + .1~.(maxFiles-2)，最老内容被删除且编号越小越新", async () => {
    const sink = createFileSink({
      root: ws.dir,
      // 单行 JSONL（中文按 UTF-8 三字节）本身就超过 50 字节，故除首行外每次写入都触发轮转。
      maxBytes: 50,
      maxFiles: 3, // active + .1 + .2，不应出现 .3
      onError: vi.fn(),
    });

    for (let i = 0; i < 5; i++) sink.write(entry(`日志行-${i}`));
    await drain();

    const dir = ws.path(".warpcode", "logs");
    const names = readdirSync(dir).sort();
    expect(names).toEqual(["warpcode.log", "warpcode.log.1", "warpcode.log.2"]);

    // 有界保留的代价就是最老两条（0、1）被删；留存内容按"编号越小越新"精确落位。
    expect(readJsonl(join(dir, "warpcode.log")).map((e) => e.message)).toEqual(["日志行-4"]);
    expect(readJsonl(join(dir, "warpcode.log.1")).map((e) => e.message)).toEqual(["日志行-3"]);
    expect(readJsonl(join(dir, "warpcode.log.2")).map((e) => e.message)).toEqual(["日志行-2"]);
  });

  it("继承进程重启前的旧文件尺寸：首条写入即按旧尺寸判轮转", async () => {
    // 预置一个超上限的活动文件（单行合法 JSONL），模拟进程带着历史日志重启。
    ws.write(".warpcode/logs/warpcode.log", JSON.stringify(entry(`历史日志${"x".repeat(180)}`)) + "\n");
    const sink = createFileSink({ root: ws.dir, maxBytes: 80, onError: vi.fn() });

    sink.write(entry("新日志"));
    await drain();

    const dir = ws.path(".warpcode", "logs");
    // 旧活动文件被改名 .1，新条目落在全新的 active。
    expect(readJsonl(join(dir, "warpcode.log.1"))[0].message).toMatch(/^历史日志/);
    expect(readJsonl(join(dir, "warpcode.log"))[0].message).toBe("新日志");
  });

  it("只读目录下写盘失败只转 onError：write 不抛、后续写入走同一报错路径", async () => {
    const onError = vi.fn();
    const sink = createFileSink({ root: ws.dir, onError });

    // 去掉工作区写位，mkdir 惰性建目录即 EACCES；结束后恢复以便 cleanup 删树。
    chmodSync(ws.dir, 0o555);
    try {
      expect(() => sink.write(entry("注定失败"))).not.toThrow();
      expect(() => sink.write(entry("再次失败"))).not.toThrow();
      await drain();
    } finally {
      chmodSync(ws.dir, 0o700);
    }

    expect(onError).toHaveBeenCalledTimes(2);
    // 错误对象保留原始 fs 语义，不被包成业务错误。
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
  });
});
