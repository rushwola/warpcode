/**
 * file-sink：运行日志的落盘通道（β2）。
 *
 * 与 α2 sessions 脏腑的会话日志是两条设施（spec §5.2）：这里写开发者调试日志，
 * 目录固定在 <root>/.warpcode/logs/，单文件 5MB、保留 5 个（active + .1~.4），
 * 超限滚动改名。落盘是 fire-and-forget：内部用回调链把所有写操作串行化
 *（不用 Promise.withResolvers——内核既有纪律），任何 fs 异常都在链内 try/catch
 * 吃光并转 onError（生产接 kernel:error），绝不把拒绝传播给 logger 的调用方，
 * 即"磁盘满/目录只读不能让 turn 失败"。
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { LogEntry, LogSink } from "../types.js";

/** 单文件尺寸上限：5MB。 */
export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** 保留文件数：active 加 .1~.4 共 5 个。 */
export const DEFAULT_LOG_MAX_FILES = 5;
/** 活动日志文件名；滚动件按 warpcode.log.1、.2… 编号（越小越新）。 */
const ACTIVE_FILE = "warpcode.log";

export interface FileSinkOptions {
  /** 工作区根；日志目录固定为其下 .warpcode/logs。 */
  root: string;
  /** 测试可调小的尺寸上限。 */
  maxBytes?: number;
  /** 测试可调小的保留文件数。 */
  maxFiles?: number;
  /** fs 异常收口（生产由插件接到 kernel:error 事件）。 */
  onError: (error: unknown) => void;
}

export function createFileSink(options: FileSinkOptions): LogSink {
  const dir = join(options.root, ".warpcode", "logs");
  const activePath = join(dir, ACTIVE_FILE);
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_LOG_MAX_FILES;

  /** 活动文件已写字节；首次写入前用 stat 初始化，承接进程重启前的旧日志。 */
  let bytesWritten = 0;
  /** 目录惰性创建标志：只读目录下首次 write 即抛，之后每条都走同一条报错路径。 */
  let dirEnsured = false;

  /**
   * 串行化队列：每条 write 挂到链尾，前一条落盘后才执行下一条，
   * 保证多行日志不交错、轮转与追加不竞争。catch 放在链内而不是 write 调用处——
   * 写盘是异步排队的，调用方拿不到当次失败，只能在发生时通知 onError。
   */
  let chain: Promise<void> = Promise.resolve();

  /** 惰性建目录并继承旧文件尺寸；任何 fs 异常都不吞，留给 write 的 try 收口。 */
  function ensureDir(): void {
    if (dirEnsured) return;
    mkdirSync(dir, { recursive: true });
    if (existsSync(activePath)) bytesWritten = statSync(activePath).size;
    dirEnsured = true;
  }

  /**
   * 滚动改名：先删最老的 .(maxFiles-1) 腾出名额，再从大到小依次后移
   *（.1→.2 必须先于 active→.1，否则会覆盖尚未搬走的 .1），最后 active 变 .1。
   */
  function rotate(): void {
    const oldest = join(dir, `${ACTIVE_FILE}.${maxFiles - 1}`);
    if (existsSync(oldest)) unlinkSync(oldest);
    for (let i = maxFiles - 2; i >= 1; i--) {
      const from = join(dir, `${ACTIVE_FILE}.${i}`);
      if (existsSync(from)) renameSync(from, join(dir, `${ACTIVE_FILE}.${i + 1}`));
    }
    renameSync(activePath, join(dir, `${ACTIVE_FILE}.1`));
    bytesWritten = 0;
  }

  return {
    write(entry) {
      // JSON Lines：每行一条独立 JSON，时间戳/级别/上下文同帧，grep/jq 可直接消费。
      const line = JSON.stringify(entry) + "\n";
      const lineBytes = Buffer.byteLength(line);
      chain = chain.then(() => {
        try {
          ensureDir();
          // bytes>0 守卫：空文件不必轮转（首条写入前 stat 可能恰好为 0）。
          if (bytesWritten > 0 && bytesWritten + lineBytes > maxBytes) rotate();
          appendFileSync(activePath, line);
          bytesWritten += lineBytes;
        } catch (error) {
          // 吃光：日志设施没有让 turn 失败的权力（spec §5.2 纪律）。
          options.onError(error);
        }
      });
    },
  };
}
