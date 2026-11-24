/**
 * 最小 zip 编解码（v2.1-L1，`.warpbody` 容器）。零依赖，只用 node:zlib。
 *
 * 为什么自己实现而不引库：项目"早期阶段依赖最少"，而 .warpbody 只需要"文件名→字节"的
 * 平面归档；真实 zip 格式让朋友能用系统自带工具打开检查内容（安全上这是优点：包内容透明）。
 * 不用 zlib.crc32：它在 Node 22.2.0 才出现，而 engines 声明 >=22.0.0，自带查表更稳。
 *
 * 本模块解析的是**不可信输入**（别人发来的包），所以读取侧刻意保守：
 * - 只认 store(0)/deflate(8)，拒绝加密、zip64、多盘；
 * - 路径白名单化（拒 `..`/绝对/反斜杠/盘符/空段），防 zip-slip；
 * - 条目数、单文件、总解压量三道上限，解压后按**实际字节**判断，不信任头部声明（防 zip 炸弹）；
 * - 重名条目直接拒绝（防"后者覆盖前者"的内容偷换）；
 * - 只收普通文件，目录条目忽略，符号链接无法表达（不读 external attr 即不会物化为链接）。
 */
import { deflateRawSync, inflateRawSync } from "node:zlib";

export class ZipError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ZipError";
  }
}

/** 读取侧资源上限：人体包是源码文本，远小于这些值；超限几乎必是恶意或误打包。 */
export const ZIP_LIMITS = {
  maxEntries: 500,
  /** 单个解压后文件上限，与插件文件面 1 MiB 上限同量级。 */
  maxFileBytes: 1024 * 1024,
  /** 解压后总量上限。 */
  maxTotalBytes: 16 * 1024 * 1024,
  /** 整个 zip 文件体积上限（读取前先挡，避免为巨型输入做任何解析）。 */
  maxArchiveBytes: 16 * 1024 * 1024,
} as const;

// ---- CRC32（IEEE 802.3，zip 标准） ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

// ---- 路径校验（读写两侧共用，写侧也校验是为了不产出自己都拒收的包） ----

/**
 * 归档内路径校验：只允许相对、正斜杠、无 `.`/`..`/空段、无控制字符。
 * 返回问题描述，合法返回 null。
 */
export function checkArchivePath(path: string): string | null {
  if (path.length === 0 || path.length > 240) return "路径为空或过长";
  if (path.includes("\\")) return "路径含反斜杠";
  if (path.startsWith("/") || /^[a-zA-Z]:/.test(path)) return "路径是绝对路径";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return "路径含控制字符";
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") return "路径含空段或 ./..";
  }
  return null;
}

// ---- 写 ----

export interface ZipFile {
  path: string;
  data: Uint8Array;
}

/** 固定 DOS 时间戳（1980-01-01）：产物字节确定，同内容同包，便于 hash 与测试。 */
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1; // 1980-01-01

export function createZip(files: readonly ZipFile[]): Buffer {
  const seen = new Set<string>();
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const problem = checkArchivePath(file.path);
    if (problem) throw new ZipError("bad_path", `写入拒绝非法路径 "${file.path}"：${problem}`);
    if (seen.has(file.path)) throw new ZipError("duplicate", `重复路径 "${file.path}"`);
    seen.add(file.path);

    const name = Buffer.from(file.path, "utf8");
    const raw = Buffer.from(file.data);
    const deflated = deflateRawSync(raw);
    // 压缩不划算就 store：小文件 deflate 反而变大很常见。
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // flags: bit 11 = UTF-8 文件名
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    // extra/comment/disk/internal attr/external attr 全 0：不携带 unix 模式位，
    // 因此 symlink 无从表达，解包侧也就不会有物化链接的路径。
    central.writeUInt32LE(offset, 42);

    localParts.push(local, name, body);
    centralParts.push(central, name);
    offset += local.length + name.length + body.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

// ---- 读 ----

/**
 * 解包到内存。任何异常/越界/可疑一律抛 ZipError，不返回部分结果——
 * 半解开的包比拒收更危险（调用方可能拿残缺内容继续落盘）。
 */
export function readZip(archive: Uint8Array): ZipFile[] {
  if (archive.length > ZIP_LIMITS.maxArchiveBytes) {
    throw new ZipError("archive_too_large", `压缩包超过 ${ZIP_LIMITS.maxArchiveBytes} 字节上限`);
  }
  const buf = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  if (buf.length < 22) throw new ZipError("bad_zip", "文件太小，不是 zip");

  // EOCD 在尾部；允许最多 64KiB 注释，从后向前找签名。
  let eocdAt = -1;
  const searchFrom = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= searchFrom; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdAt = i;
      break;
    }
  }
  if (eocdAt < 0) throw new ZipError("bad_zip", "找不到 zip 目录结尾，文件不是有效 zip");

  const diskNo = buf.readUInt16LE(eocdAt + 4);
  const cdDisk = buf.readUInt16LE(eocdAt + 6);
  const entriesOnDisk = buf.readUInt16LE(eocdAt + 8);
  const totalEntries = buf.readUInt16LE(eocdAt + 10);
  const cdSize = buf.readUInt32LE(eocdAt + 12);
  const cdOffset = buf.readUInt32LE(eocdAt + 16);

  if (diskNo !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw new ZipError("unsupported", "不支持多盘 zip");
  }
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new ZipError("unsupported", "不支持 zip64");
  }
  if (totalEntries > ZIP_LIMITS.maxEntries) {
    throw new ZipError("too_many_entries", `条目数 ${totalEntries} 超过上限 ${ZIP_LIMITS.maxEntries}`);
  }
  if (cdOffset + cdSize > eocdAt) throw new ZipError("bad_zip", "中央目录越界");

  const files: ZipFile[] = [];
  const seen = new Set<string>();
  let total = 0;
  let cursor = cdOffset;

  for (let n = 0; n < totalEntries; n += 1) {
    if (cursor + 46 > eocdAt || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new ZipError("bad_zip", "中央目录条目损坏");
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compSize = buf.readUInt32LE(cursor + 20);
    const declaredSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localOffset = buf.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLen > eocdAt) throw new ZipError("bad_zip", "条目名越界");
    const name = buf.toString("utf8", cursor + 46, cursor + 46 + nameLen);
    cursor += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x1) throw new ZipError("unsupported", `条目 "${name}" 已加密，不支持`);
    if (compSize === 0xffffffff || declaredSize === 0xffffffff) {
      throw new ZipError("unsupported", "不支持 zip64");
    }

    // 目录条目（以 / 结尾且无内容）忽略：包只有"文件"语义，目录由文件路径隐含。
    if (name.endsWith("/") && declaredSize === 0) continue;

    const problem = checkArchivePath(name);
    if (problem) throw new ZipError("bad_path", `条目 "${name}" 路径非法：${problem}`);
    if (seen.has(name)) throw new ZipError("duplicate", `条目 "${name}" 重复`);
    seen.add(name);

    if (declaredSize > ZIP_LIMITS.maxFileBytes) {
      throw new ZipError("file_too_large", `条目 "${name}" 声明大小 ${declaredSize} 超过单文件上限`);
    }
    if (method !== 0 && method !== 8) {
      throw new ZipError("unsupported", `条目 "${name}" 使用不支持的压缩方式 ${method}`);
    }

    // 本地头：数据起点以本地头的 name/extra 长度为准（与中央目录的 extra 长度可以不同）。
    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new ZipError("bad_zip", `条目 "${name}" 本地头损坏`);
    }
    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > cdOffset) throw new ZipError("bad_zip", `条目 "${name}" 数据越界`);
    const compressed = buf.subarray(dataStart, dataStart + compSize);

    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compressed);
    } else {
      try {
        // maxOutputLength 在解压过程中强制：炸弹在膨胀到内存之前就被截断，而不是事后量尺寸。
        data = inflateRawSync(compressed, { maxOutputLength: ZIP_LIMITS.maxFileBytes });
      } catch {
        throw new ZipError("bad_data", `条目 "${name}" 解压失败或超过单文件上限`);
      }
    }

    // 以实际解压结果为准：头部声明可以撒谎。
    if (data.length > ZIP_LIMITS.maxFileBytes) {
      throw new ZipError("file_too_large", `条目 "${name}" 实际解压 ${data.length} 字节超过单文件上限`);
    }
    if (data.length !== declaredSize) {
      throw new ZipError("bad_data", `条目 "${name}" 实际大小与声明不符（可能是炸弹或损坏）`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new ZipError("bad_data", `条目 "${name}" CRC 校验失败，内容已损坏或被篡改`);
    }
    total += data.length;
    if (total > ZIP_LIMITS.maxTotalBytes) {
      throw new ZipError("archive_too_large", `解压总量超过 ${ZIP_LIMITS.maxTotalBytes} 字节上限`);
    }
    files.push({ path: name, data });
  }
  return files;
}
