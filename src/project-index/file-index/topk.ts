/**
 * 固定容量的 Top-K 集合（按分数升序维护）。
 *
 * 模糊搜索要在几万到几十万条路径里挑出最好的 K 条（K 通常 ≤100）。对全部命中做
 * Array.sort 是 O(n log n) 且要为每条结果分配对象；这里维护一个长度不超过 K 的升序
 * 数组，用二分查找插入位置，满了之后只有比当前最差（数组首项）更好的候选才会被接纳，
 * 均摊开销接近 O(n log K)。
 *
 * 分数约定：越大越好（与 nucleo "越小越好" 的内部约定相反，这里在调用层做了翻转，
 * 让"高分=好匹配"更直观）。
 */
export type TopKEntry<T> = { score: number; value: T };

export class TopK<T> {
  private readonly items: Array<TopKEntry<T>> = [];

  constructor(private readonly capacity: number) {
    if (capacity <= 0) {
      throw new Error("TopK capacity must be positive");
    }
  }

  /** 当前已接纳的条目数。 */
  get size(): number {
    return this.items.length;
  }

  /**
   * 尝试接纳一个候选。
   *
   * @returns 是否真的被纳入（未满，或比当前最差候选更好）。
   */
  add(score: number, value: T): boolean {
    if (this.items.length < this.capacity) {
      this.insertSorted({ score, value });
      return true;
    }
    // 已满：只有严格优于当前最差项才插入，并挤掉最差项保持容量。
    if (score <= this.items[0]!.score) {
      return false;
    }
    this.insertSorted({ score, value });
    this.items.shift();
    return true;
  }

  /**
   * 按分数从高到低返回所有接纳的条目（best first）。
   */
  values(): Array<TopKEntry<T>> {
    return this.items.slice().reverse();
  }

  /**
   * 当前集合里的最低分（最差候选）。集合为空时返回 -Infinity。
   *
   * 搜索主循环用它做"gap-bound reject"：连理论最高分都超不过 threshold 的候选
   * 可以直接跳过更昂贵的边界打分。
   */
  threshold(): number {
    return this.items.length === this.capacity ? this.items[0]!.score : -Infinity;
  }

  private insertSorted(entry: TopKEntry<T>): void {
    // 二分找第一个 score >= entry.score 的位置，保证升序且相等时新项靠后（稳定）。
    let lo = 0;
    let hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.items[mid]!.score < entry.score) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    this.items.splice(lo, 0, entry);
  }
}
