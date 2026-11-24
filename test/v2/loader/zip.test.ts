/**
 * v2.1-L1 zip 编解码：往返正确性 + 对不可信输入的每一道防线。
 *
 * 解析器的价值在对抗输入上，所以恶意样本是手工拼的真实 zip 字节：
 * createZip 自己会拒绝写入非法路径，攻击样本必须绕过它才有说服力。
 */
import { describe, expect, it } from "vitest";
import { deflateRawSync } from "node:zlib";
import {
  checkArchivePath,
  crc32,
  createZip,
  readZip,
  ZIP_LIMITS,
  ZipError,
} from "../../../src/v2/plugins/loader/zip.js";

const text = (s: string): Uint8Array => Buffer.from(s, "utf8");

/** 绕过 createZip 的校验，手工拼单条目 zip，用来构造恶意样本。 */
function rawZip(opts: {
  name: string;
  data: Uint8Array;
  method?: 0 | 8;
  /** 覆盖头部声明的未压缩大小（谎报）。 */
  declaredSize?: number;
  /** 覆盖 CRC（篡改）。 */
  crc?: number;
  flags?: number;
  /** 额外追加的同名条目份数（重名攻击）。 */
  duplicates?: number;
}): Buffer {
  const method = opts.method ?? 0;
  const raw = Buffer.from(opts.data);
  const body = method === 8 ? deflateRawSync(raw) : raw;
  const name = Buffer.from(opts.name, "utf8");
  const crc = opts.crc ?? crc32(raw);
  const declared = opts.declaredSize ?? raw.length;
  const flags = opts.flags ?? 0;
  const copies = 1 + (opts.duplicates ?? 0);

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (let i = 0; i < copies; i += 1) {
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(declared, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(copies, 8);
  eocd.writeUInt16LE(copies, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

describe("v2.1-L1 zip 往返", () => {
  it("多文件往返内容一致，含中文名与空文件", () => {
    const files = [
      { path: "body.jsonc", data: text('{ "name": "x" }') },
      { path: "plugins/a/index.ts", data: text("export const x = 1;\n".repeat(200)) },
      { path: "plugins/a/中文.md", data: text("你好") },
      { path: "plugins/a/empty.ts", data: new Uint8Array() },
    ];
    const back = readZip(createZip(files));
    expect(back.map((f) => f.path)).toEqual(files.map((f) => f.path));
    for (let i = 0; i < files.length; i += 1) {
      expect(Buffer.from(back[i].data).equals(Buffer.from(files[i].data))).toBe(true);
    }
  });

  it("产物字节确定：同内容两次打包逐字节相同（固定时间戳，便于 hash）", () => {
    const files = [{ path: "a.ts", data: text("same") }];
    expect(createZip(files).equals(createZip(files))).toBe(true);
  });

  it("可压缩内容确实被 deflate（体积小于原文）", () => {
    const big = text("abc".repeat(5000));
    expect(createZip([{ path: "big.ts", data: big }]).length).toBeLessThan(big.length / 4);
  });

  it("写入侧拒绝非法路径与重复路径，不产出自己都拒收的包", () => {
    expect(() => createZip([{ path: "../evil", data: text("x") }])).toThrow(ZipError);
    expect(() =>
      createZip([
        { path: "a.ts", data: text("1") },
        { path: "a.ts", data: text("2") },
      ]),
    ).toThrow(/重复/);
  });

  it("crc32 对标准向量正确（'123456789' → 0xCBF43926）", () => {
    expect(crc32(text("123456789"))).toBe(0xcbf43926);
  });
});

describe("v2.1-L1 zip 路径白名单（zip-slip）", () => {
  it.each([
    ["../escape.ts", "上级目录"],
    ["a/../../escape.ts", "嵌套上级"],
    ["/etc/passwd", "绝对路径"],
    ["C:/windows/x", "盘符"],
    ["a\\b.ts", "反斜杠"],
    ["a//b.ts", "空段"],
    ["./a.ts", "点段"],
    ["a/\u0000b", "控制字符"],
  ])("读取拒绝 %s（%s）", (name) => {
    expect(() => readZip(rawZip({ name, data: text("x") }))).toThrow(/路径非法/);
  });

  it("checkArchivePath 对合法路径返回 null", () => {
    expect(checkArchivePath("plugins/my-tools/index.ts")).toBeNull();
    expect(checkArchivePath("body.jsonc")).toBeNull();
  });
});

describe("v2.1-L1 zip 资源上限（炸弹/超大）", () => {
  it("高压缩比炸弹：解压中途就被截断，而不是膨胀进内存后才量尺寸", () => {
    // 4MiB 的零，deflate 后只有几 KB：头部谎报成很小，实际解压远超单文件上限。
    const bomb = Buffer.alloc(4 * 1024 * 1024);
    const zip = rawZip({ name: "bomb.ts", data: bomb, method: 8, declaredSize: 10 });
    expect(() => readZip(zip)).toThrow(ZipError);
  });

  it("声明大小超过单文件上限：读取前就拒", () => {
    const zip = rawZip({
      name: "huge.ts",
      data: text("x"),
      declaredSize: ZIP_LIMITS.maxFileBytes + 1,
    });
    expect(() => readZip(zip)).toThrow(/单文件上限/);
  });

  it("头部声明大小与实际解压不符：拒（撒谎的头）", () => {
    const zip = rawZip({ name: "liar.ts", data: text("hello world"), declaredSize: 3 });
    expect(() => readZip(zip)).toThrow(/不符/);
  });

  it("条目数超过上限：拒", () => {
    const files = Array.from({ length: ZIP_LIMITS.maxEntries + 1 }, (_, i) => ({
      path: `f${i}.ts`,
      data: text("x"),
    }));
    expect(() => readZip(createZip(files))).toThrow(/条目数/);
  });

  it("总解压量超过上限：拒", () => {
    // 每个文件在单文件上限内，但累计超过总上限。
    const chunk = Buffer.alloc(900 * 1024, 0x61);
    const files = Array.from({ length: 20 }, (_, i) => ({ path: `f${i}.ts`, data: chunk }));
    expect(() => readZip(createZip(files))).toThrow(/总量/);
  });

  it("整个压缩包超过体积上限：读取前就拒，不做任何解析", () => {
    const huge = new Uint8Array(ZIP_LIMITS.maxArchiveBytes + 1);
    expect(() => readZip(huge)).toThrow(/上限/);
  });
});

describe("v2.1-L1 zip 完整性与不支持的特性", () => {
  it("CRC 被篡改：拒（内容被改过的信号）", () => {
    const zip = rawZip({ name: "a.ts", data: text("original"), crc: 0xdeadbeef });
    expect(() => readZip(zip)).toThrow(/CRC/);
  });

  it("同名条目：拒（防后者覆盖前者的内容偷换）", () => {
    const zip = rawZip({ name: "a.ts", data: text("x"), duplicates: 1 });
    expect(() => readZip(zip)).toThrow(/重复/);
  });

  it("加密条目：明确拒绝而非降级处理", () => {
    const zip = rawZip({ name: "a.ts", data: text("x"), flags: 0x1 });
    expect(() => readZip(zip)).toThrow(/加密/);
  });

  it("未知压缩方式：拒", () => {
    const zip = rawZip({ name: "a.ts", data: text("x") });
    // 把中央目录里的 method 字段改成 99（bzip2 之外的未知值）。
    const eocdAt = zip.length - 22;
    const cdOffset = zip.readUInt32LE(eocdAt + 16);
    zip.writeUInt16LE(99, cdOffset + 10);
    expect(() => readZip(zip)).toThrow(/压缩方式/);
  });

  it("不是 zip / 太小 / 截断：拒且错误可读", () => {
    expect(() => readZip(text("this is not a zip file at all, just text........"))).toThrow(ZipError);
    expect(() => readZip(text("tiny"))).toThrow(/太小/);
    const good = createZip([{ path: "a.ts", data: text("x".repeat(100)) }]);
    expect(() => readZip(good.subarray(0, good.length - 10))).toThrow(ZipError);
  });

  it("目录条目被忽略，不会因空目录条目误判", () => {
    const zip = rawZip({ name: "plugins/", data: new Uint8Array() });
    expect(readZip(zip)).toEqual([]);
  });
});
