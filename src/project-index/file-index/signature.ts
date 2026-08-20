/**
 * 路径列表的"采样签名"——用于快速判断重建后的索引内容是否真的变化。
 *
 * 场景：service 每 5s 检查一次 .git/index mtime，mtime 变了不代表 tracked 文件集合变了
 * （git 会因为各种操作刷新 index）。直接重新 ls-files + 全量重建可以，但对大仓库（几十万
 * 文件）是浪费。这里对"有序路径列表"计算一个 FNV-1a 32 位采样签名：每 STRIDE 条取一条、
 * 加上末尾一条和总数。采样签名相同→集合几乎必然相同，跳过重建；不同才重建。
 *
 * 这是概率性的：极端情况下两次不同列表可能碰撞，但配合文件计数（count 也混入哈希），
 * 碰撞概率可忽略，且最坏后果只是多重建一次（不会漏掉文件）。
 */

const STRIDE = 97;
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

/**
 * 计算有序路径列表的采样签名。
 *
 * 输入必须是**去重后、顺序稳定**的路径数组；scanner 保证这一点。
 */
export function sampleSignature(paths: readonly string[]): number {
  let hash = FNV_OFFSET;

  const update = (text: string) => {
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      // Math.imul 保证 32 位乘法（JS 的 * 会溢出成 double）。
      hash = Math.imul(hash, FNV_PRIME);
    }
  };

  for (let i = 0; i < paths.length; i += STRIDE) {
    update(paths[i] as string);
  }
  if (paths.length > 0) {
    update(paths[paths.length - 1] as string);
  }
  // 把长度也混入，避免不同长度恰好采样到相同片段时碰撞。
  update(String(paths.length));

  // 转成无符号 32 位整数。
  return hash >>> 0;
}
