/**
 * 全局人体库（v2.1-L1）：多个人体定义的本地存储与按引用解析。
 *
 * 布局：
 *   <bodiesRoot>/<name>@<version>/
 *     body.jsonc     人体清单（含元数据/拓扑/接线/persona）
 *     plugins/       随包 file 插件源码（与工作区 .warpcode/plugins 同形状）
 *
 * 设计纪律：
 * - 根目录可注入（仿 credentials.authFilePath），测试用临时目录，生产默认 ~/.warpcode/bodies；
 * - 本模块只负责"存取与引用解析"，拓扑合法性由 body-validate 负责，调用方组合两者，
 *   避免存储层和校验规则互相耦合；
 * - 人体引用格式固定 name@version，目录名即定位键，封死路径穿越（不允许 / 与 ..）。
 */
import { homedir } from "node:os";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { parse, printParseErrorCode, type ParseError } from "jsonc-parser";
import { SAFE_NAME_PATTERN } from "./manifest.js";
import type { BodyManifest } from "./body-manifest.js";
import { checkArchivePath } from "./zip.js";

/** 人体引用（项目 assembly 里写的 "name@version"）。 */
export type BodyRef = string;

/** 库中一个人体的目录元信息。 */
export interface StoredBody {
  name: string;
  version: string;
  ref: BodyRef;
  directory: string;
}

export class BodyStoreError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BodyStoreError";
  }
}

/** 引用格式：安全 name + @ + 非空 version，整体只能是单段路径。 */
const REF_PATTERN = /^([a-z0-9][a-z0-9._-]*)@([^@/\\]+)$/i;

export function parseBodyRef(ref: BodyRef): { name: string; version: string } {
  const match = REF_PATTERN.exec(ref);
  if (!match) {
    throw new BodyStoreError("bad_ref", `人体引用格式必须是 name@version，收到 "${ref}"`);
  }
  return { name: match[1], version: match[2] };
}

export interface BodyStoreOptions {
  /** 测试注入的库根；缺省 ~/.warpcode/bodies。 */
  bodiesRoot?: string;
}

export class BodyStore {
  private readonly root: string;

  constructor(options: BodyStoreOptions = {}) {
    this.root = options.bodiesRoot ?? join(homedir(), ".warpcode", "bodies");
  }

  /** 库根绝对路径（web/REPL 提示与测试断言用）。 */
  get rootDir(): string {
    return this.root;
  }

  /** 列出库内全部人体；目录名不合法的跳过并 loud 提示，不静默吞掉。 */
  listBodies(): StoredBody[] {
    if (!existsSync(this.root)) return [];
    const result: StoredBody[] = [];
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const parsed = safeParseRef(entry.name);
      if (!parsed) {
        throw new BodyStoreError("bad_dir", `人体库存在非标准目录 "${entry.name}"，应为 name@version`);
      }
      result.push({
        ...parsed,
        ref: entry.name,
        directory: join(this.root, entry.name),
      });
    }
    return result.sort((a, b) => a.ref.localeCompare(b.ref));
  }

  /** 按引用定位人体目录；不存在即抛错（调用方决定引导导入还是报错）。 */
  resolve(ref: BodyRef): StoredBody {
    const parsed = parseBodyRef(ref);
    const directory = join(this.root, ref);
    if (!existsSync(directory)) {
      throw new BodyStoreError("not_found", `人体 "${ref}" 不在全局库中，请先导入`);
    }
    return { ...parsed, ref, directory };
  }

  /** 读取并做 JSONC 语法解析；不做拓扑校验（validateBody 负责）。 */
  readManifest(ref: BodyRef): BodyManifest {
    const stored = this.resolve(ref);
    const file = join(stored.directory, "body.jsonc");
    if (!existsSync(file)) {
      throw new BodyStoreError("missing_manifest", `人体 "${ref}" 缺少 body.jsonc`);
    }
    return parseBodyJsonc(readFileSync(file, "utf8"), ref);
  }

  /**
   * 落库一个人体：写 body.jsonc，目录名以清单内 name/version 为准（忽略外部传入 ref），
   * 防止目录名与清单内容不一致。已存在同名同版本时拒绝，避免静默覆盖可分享产物。
   */
  saveManifest(manifest: BodyManifest): StoredBody {
    if (!SAFE_NAME_PATTERN.test(manifest.name)) {
      throw new BodyStoreError("bad_name", `人体名非法："${manifest.name}"`);
    }
    const ref = `${manifest.name}@${manifest.version}`;
    const directory = join(this.root, ref);
    if (existsSync(directory)) {
      throw new BodyStoreError("already_exists", `人体 "${ref}" 已存在；改版本号后再保存`);
    }
    mkdirSync(directory, { recursive: true });
    // 落盘前再解析一次，保证写进去的是合法 JSONC（序列化产物本身合法，这里守 future 改动）。
    const text = JSON.stringify(manifest, null, 2);
    parseBodyJsonc(text, ref);
    writeFileSync(join(directory, "body.jsonc"), text, "utf8");
    return { name: manifest.name, version: manifest.version, ref, directory };
  }

  /** 删除人体目录；不存在按 no-op 处理，与"取消引用"语义对齐。 */
  deleteBody(ref: BodyRef): void {
    const stored = this.resolve(ref);
    rmSync(stored.directory, { recursive: true, force: true });
  }

  /**
   * 落库一个带插件源码的完整人体（.warpbody 导入与"另存为人体"共用）。
   * files 的路径相对人体根（body.jsonc 由本方法写，不允许调用方自带），
   * 同名同版本沿用 saveManifest 的拒绝语义，防止静默覆盖可分享产物。
   */
  saveBodyWithFiles(
    manifest: BodyManifest,
    files: { path: string; data: Uint8Array }[],
  ): StoredBody {
    const stored = this.saveManifest(manifest); // 先建目录、写 body.jsonc、做重名保护
    for (const file of files) {
      // 包内路径纪律与 zip 层同源：拒穿越、拒绝对位置，落盘前再守一次。
      const problem = checkArchivePath(file.path);
      if (problem) {
        rmSync(stored.directory, { recursive: true, force: true });
        throw new BodyStoreError("bad_path", `人体文件路径 "${file.path}" 非法：${problem}`);
      }
      const target = join(stored.directory, file.path);
      const inside = relative(stored.directory, target);
      if (inside.startsWith("..") || inside.split(sep).includes("..")) {
        rmSync(stored.directory, { recursive: true, force: true });
        throw new BodyStoreError("path_escape", `人体文件 "${file.path}" 逃出人体目录`);
      }
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, file.data);
    }
    return stored;
  }

  /**
   * 读出人体全部文件（body.jsonc 除外，它由 readManifest 单独提供），
   * 路径相对人体根，供 .warpbody 导出复用。目录遍历拒绝 symlink，与工作区 walk 同纪律。
   */
  readBodyFiles(ref: BodyRef): { path: string; data: Uint8Array }[] {
    const stored = this.resolve(ref);
    const result: { path: string; data: Uint8Array }[] = [];
    const walk = (dir: string, relPrefix: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) {
          throw new BodyStoreError("symlink_rejected", `人体目录不允许符号链接：${entry.name}`);
        }
        const absolute = join(dir, entry.name);
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(absolute, rel);
        } else if (entry.isFile()) {
          result.push({ path: rel, data: readFileSync(absolute) });
        }
      }
    };
    walk(stored.directory, "");
    // body.jsonc 由 exportBody 从清单单独写入，归档文件只收 plugins/ 等其余内容，
    // 否则导出侧会出现两个 body.jsonc（zip 层重名拒绝）。
    return result.filter((file) => file.path !== "body.jsonc");
  }
}

/** listBodies 用的宽松解析：目录名非法时返回 null 而非抛异常，由上层统一报错。 */
function safeParseRef(dirName: string): { name: string; version: string } | null {
  try {
    return parseBodyRef(dirName);
  } catch {
    return null;
  }
}

/** body.jsonc 的 JSONC 解析；语法错误转 BodyStoreError，保持错误体系一致。 */
function parseBodyJsonc(text: string, ref: string): BodyManifest {
  const errors: ParseError[] = [];
  const parsed = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) {
    const detail = errors.map((e) => printParseErrorCode(e.error)).join(", ");
    throw new BodyStoreError("bad_jsonc", `人体 "${ref}" 的 body.jsonc 语法错误：${detail}`);
  }
  return parsed as BodyManifest;
}
