/**
 * 插件文件面的路径安全纯函数（β3）。
 *
 * web 文件面是 loopback 无鉴权前提下的第一个"写面"，路径安全是核心对抗面。
 * 本模块刻意不依赖 node:http，只做"插件目录两段锁定"：先锁插件名（目录名），
 * 再锁插件内相对路径。范式对齐 web/server/static.ts 的 decode→resolve→前缀判定，
 * 但比静态面多两层：段级字符校验（静态面靠 resolve 兜底，这里要给出 400 级别的
 * 精确错误）与 symlink lstat 拒绝（前缀判定挡不住链接绕过）。
 *
 * 双层防御约定：HTTP 路由是外层（先 decode 再调本模块拦掉非法请求），
 * pluginWorkspace 脏腑是内层（每个方法入口用同一已 decode 输入再调一次），
 * 因此本模块的 resolve 函数契约要求"已 decode 输入"，decode 单独成函数，
 * 杜绝两层各自 decode 导致的双重解码语义漂移。
 */
import { existsSync, lstatSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { assertSafePluginName } from "./manifest.js";

/** 路径穿越类错误：HTTP 层据此映射 403，消息只带相对片段，不回显磁盘绝对路径。 */
export class PathEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathEscapeError";
  }
}

/**
 * 可经文件面写入的扩展名白名单。
 * 无白名单外类型：要支持新类型必须改这里显式评审，而不是让调用方随意传后缀。
 */
export const WRITABLE_EXTENSIONS = new Set([".ts", ".tsx", ".json", ".css", ".md"]);

/** 百分号解码独立成步：畸形编码与静态面同型按穿越拒绝。 */
export function decodePluginRelativePath(rawPath: string): string {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    throw new PathEscapeError("插件相对路径含畸形百分号编码");
  }
}

/**
 * 段级校验：在 resolve 之前先按字符串形状拒绝危险输入。
 * 同时认 "/" 与 "\" 作分隔符——Windows 盘符/反斜杠变体不能靠部署平台侥幸放行。
 */
function assertRelativeSegments(decodedPath: string): void {
  if (decodedPath.includes("\u0000")) {
    throw new PathEscapeError("插件相对路径不允许 NUL 字符");
  }
  // POSIX 绝对路径、Windows 盘符、带 scheme 的 URL（file:// 等）一律拒绝。
  if (decodedPath.startsWith("/") || decodedPath.startsWith("\\")) {
    throw new PathEscapeError("插件相对路径不允许绝对路径片段");
  }
  if (/^[A-Za-z]:[\\/]/.test(decodedPath)) {
    throw new PathEscapeError("插件相对路径不允许盘符");
  }
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(decodedPath)) {
    throw new PathEscapeError("插件相对路径不允许 URL scheme");
  }

  const segments = decodedPath.split(/[\\/]/);
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new PathEscapeError("插件相对路径含空段、当前目录或父目录片段");
    }
  }
}

/**
 * 从目标路径向上走到插件目录（含），对每一级"已存在"分量做 lstat，
 * 任何一级是符号链接即拒绝。不存在的级别（待新建文件）跳过——
 * 攻击面在已存在的链接分量上，新建动作本身造不出链接。
 */
function assertNoSymlink(pluginDir: string, target: string, relativePath: string): void {
  let current = target;
  // 前缀判定已保证 target 在 pluginDir 之内，循环必然在 pluginDir 收敛。
  while (current !== pluginDir) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) {
      throw new PathEscapeError(`插件路径不允许符号链接：${relativePath}`);
    }
    const parent = dirname(current);
    if (parent === current) {
      // 理论不可达（前缀判定兜底），守住文件系统根的防御性停机。
      throw new PathEscapeError(`插件路径解析越界：${relativePath}`);
    }
    current = parent;
  }
  // 插件目录自身也可能是链接（把 plugins/evil 链到 /etc 的经典绕过），同样要查。
  if (existsSync(pluginDir) && lstatSync(pluginDir).isSymbolicLink()) {
    throw new PathEscapeError(`插件目录不允许是符号链接：${relativePath}`);
  }
}

/**
 * 两段锁定的主入口。契约：decodedRelativePath 必须是已 decode 的相对路径
 * （HTTP 外层先经 decodePluginRelativePath）；空串表示插件目录本身（列树场景）。
 * 返回解析后的绝对路径，调用方不应再自行拼接，直接用返回值做 IO。
 */
export function resolvePluginFile(
  pluginsRoot: string,
  name: string,
  decodedRelativePath: string,
): string {
  // 第一段：插件名即目录名，复用 manifest 的安全字符白名单，封死名字层面的穿越。
  assertSafePluginName(name, "plugin name");

  if (decodedRelativePath !== "") assertRelativeSegments(decodedRelativePath);

  const pluginDir = resolve(join(pluginsRoot, name));
  const absolutePath =
    decodedRelativePath === "" ? pluginDir : resolve(join(pluginDir, decodedRelativePath));

  // 第二段：解析结果必须仍在插件目录之内；末尾补 sep 防 plugins-evil 同名目录前缀绕过。
  const inside = absolutePath === pluginDir || absolutePath.startsWith(pluginDir + sep);
  if (!inside) {
    throw new PathEscapeError(`路径逃出插件目录：${decodedRelativePath}`);
  }

  assertNoSymlink(pluginDir, absolutePath, decodedRelativePath);
  return absolutePath;
}

/**
 * 写入路径的额外白名单：扩展名受控、任一分段不许点开头（防 .env/.gitignore 类
 * 隐文件落点）。plugin.json 不受本函数约束——它由 workspace 的清单专通道读写，
 * 通用 PUT 拿不到这个豁免。
 */
export function assertWritablePath(decodedRelativePath: string): void {
  const segments = decodedRelativePath.split(/[\\/]/);
  for (const segment of segments) {
    if (segment.startsWith(".")) {
      throw new PathEscapeError(`插件文件面不允许点开头路径：${segment}`);
    }
  }
  const dotIndex = decodedRelativePath.lastIndexOf(".");
  const slashIndex = Math.max(
    decodedRelativePath.lastIndexOf("/"),
    decodedRelativePath.lastIndexOf("\\"),
  );
  // 点必须出现在最后一个分隔符之后才是"扩展名"，否则是目录名里的点。
  const extension = dotIndex > slashIndex ? decodedRelativePath.slice(dotIndex) : "";
  if (!WRITABLE_EXTENSIONS.has(extension)) {
    throw new PathEscapeError(`不支持的文件扩展名：${extension || "（无扩展名）"}`);
  }
}
