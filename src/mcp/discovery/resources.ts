/**
 * Resources 发现与缓存（spec §10）。
 *
 * `resources/list` 由每个 server 在连接时拉取；resource 列表在会话期间相对稳定，
 * server 可通过 `notifications/resources/list_changed` 通知失效。本模块提供一个
 * 极简的 per-server 缓存：
 *
 * - 不做大小上限的 LRU（server 数量和每 server resource 数量都很小，Map 足够）；
 * - fetcher 由调用方（registry）传入，本模块不持有连接，保持可测试；
 * - 拉取结果经递归 Unicode 清洗（resource 名/描述/MIME 是不可信数据）；
 * - 并发去重：同一 server 同时多次 get 时复用同一个 in-flight Promise，避免风暴。
 */
import { recursivelySanitizeUnicode } from "../redaction.js";
import type { McpResourceDescriptor } from "../types.js";

export type ResourceFetcher = (signal?: AbortSignal) => Promise<McpResourceDescriptor[]>;

export class ResourceCatalog {
  private readonly cache = new Map<string, McpResourceDescriptor[]>();
  private readonly inFlight = new Map<string, Promise<McpResourceDescriptor[]>>();

  /**
   * 获取某 server 的 resource 列表（命中缓存直接返回，否则调 fetcher）。
   *
   * @param serverId server 句柄 id
   * @param fetcher 实际发起 resources/list 的回调
   * @param options.force 跳过缓存强制刷新（list_changed 后用）
   */
  async get(
    serverId: string,
    fetcher: ResourceFetcher,
    options: { force?: boolean; signal?: AbortSignal } = {},
  ): Promise<McpResourceDescriptor[]> {
    if (!options.force) {
      const cached = this.cache.get(serverId);
      if (cached) return cached;
      const inflight = this.inFlight.get(serverId);
      if (inflight) return inflight;
    }

    const promise = (async () => {
      const raw = await fetcher(options.signal);
      const cleaned = Array.isArray(raw)
        ? raw
            .filter((r): r is McpResourceDescriptor => !!r && typeof r.uri === "string" && r.uri.length > 0)
            .map((r) => recursivelySanitizeUnicode(r))
        : [];
      this.cache.set(serverId, cleaned);
      return cleaned;
    })().finally(() => {
      this.inFlight.delete(serverId);
    });

    this.inFlight.set(serverId, promise);
    return promise;
  }

  /** 失效某 server 的缓存（list_changed）；不传则清空全部。 */
  invalidate(serverId?: string): void {
    if (serverId) {
      this.cache.delete(serverId);
    } else {
      this.cache.clear();
    }
  }

  /** 某 server 缓存里是否已有列表（UI 展示用，不触发网络）。 */
  has(serverId: string): boolean {
    return this.cache.has(serverId);
  }
}
