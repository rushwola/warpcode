/**
 * Frecency（frequency + recency）排序信号。
 *
 * 纯模糊匹配只看"query 与路径的字符贴合度"，但用户近期访问过的文件理应排得更靠前——
 * 这就是 frecency：把访问频率和"距今多久"结合成一个 0~1 的权重，在 service 层叠加到
 * fuzzy 分上。两个参考实现（Claude Code native-ts、opencode）都没有这个信号，是 Warpcode
 * 为"懂用户"体验加的增强。
 *
 * 设计取舍：
 *  - 纯内存、不持久化。跨会话重启后 frecency 归零是可接受的——它只是排序的微调信号，
 *    持久化要处理路径迁移/损坏/隐私，得不偿失。
 *  - 半衰期 HALFLIFE_MS = 3 天：3 天前的一次访问权重衰减到 0.5，一周以上接近 0。
 *  - tanh 归一化：访问次数的边际收益递减，避免高频文件永远霸榜。
 */

/** 3 天的毫秒数，作为指数衰减半衰期。 */
const HALFLIFE_MS = 3 * 24 * 60 * 60 * 1000;
/** ln(2)，指数衰减换算用。 */
const LN2 = Math.log(2);
/** 单条记录保留的最大访问样本数（超出后丢弃最旧的，控制内存与遍历成本）。 */
const MAX_ACCESSES = 20;

type Access = {
  /** 访问时间戳（ms，由 service 注入，避免内核直接读 Date）。 */
  at: number;
  /** 相对权重：find_file 选中=1.0，read_file/edit_file=0.6 等。 */
  w: number;
};

/**
 * 计算一次"现在"视角下的 frecency 权重，结果在 [0, 1)。
 *
 * 算法：每次访问按 e^(-ln2·Δt/halfLife) 衰减后累加，再经 tanh 压到 (0,1)。
 */
export function computeFrecency(accesses: readonly Access[], now: number): number {
  let sum = 0;
  for (const a of accesses) {
    const dt = Math.max(0, now - a.at);
    sum += a.w * Math.exp((-LN2 * dt) / HALFLIFE_MS);
  }
  return Math.tanh(sum);
}

export class FrecencyStore {
  private readonly store = new Map<string, Access[]>();

  /**
   * 记录一次访问。
   *
   * @param path 相对 workspace root 的路径。
   * @param weight 访问类型权重（选中结果=1.0，普通读取可给较小值）。
   * @param now 当前时间戳（ms），由调用方注入以保证可测试。
   */
  touch(path: string, weight: number, now: number): void {
    if (weight <= 0) return;
    const list = this.store.get(path);
    if (list === undefined) {
      this.store.set(path, [{ at: now, w: weight }]);
      return;
    }
    list.push({ at: now, w: weight });
    // 控制单条样本上限：超出后保留最近的 MAX_ACCESSES 条。
    if (list.length > MAX_ACCESSES) {
      list.splice(0, list.length - MAX_ACCESSES);
    }
  }

  /** 返回某路径当前的 frecency 权重（无记录返回 0）。 */
  weight(path: string, now: number): number {
    const list = this.store.get(path);
    if (!list || list.length === 0) return 0;
    return computeFrecency(list, now);
  }

  /**
   * 重建索引后把旧 frecency 数据合并到新路径集合：保留仍存在的路径，丢弃已消失的。
   *
   * 返回一个新的 store（不就地修改），让 service 可以原子替换。
   */
  retain(existingPaths: ReadonlySet<string>): FrecencyStore {
    const next = new FrecencyStore();
    for (const [path, accesses] of this.store) {
      if (existingPaths.has(path)) {
        next.store.set(path, accesses.slice());
      }
    }
    return next;
  }

  /** 当前记录的路径数（监控/测试用）。 */
  get size(): number {
    return this.store.size;
  }
}
