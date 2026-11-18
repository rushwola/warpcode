/**
 * file 插件构建器：esbuild 把插件 TS 入口打成自包含 ESM bundle。
 *
 * 两个关键设计：
 * 1. bundle + platform node：插件目录自包含，type-only 的 warpcode/kernel-types
 *    导入在打包时被擦除，产物里没有任何内核运行时 require（测试有 grep 断言）；
 * 2. outfile 文件名带入口 mtime：每次 reload 都是新 file:// URL，天然绕过 ESM
 *    模块缓存，不做 loader hook / --expose-internals 类 HMR。已知边界：只改附属
 *    文件、入口 mtime 不变时文件名不变——信任 hash 仍会变（hash 绑定整个产物），
 *    彻底的内容 hash 命名是 stage §12.2 登记的退路。
 *
 * β3 起插件可以有两半：host 半（node 平台，进内核 ReAct 回路）与 client 半
 * （browser 平台，进 null-origin 沙箱 iframe）。两半各自独立打包，联合信任 hash
 * 由 joinArtifactHash 按固定顺序拼接计算——host-only 分支与 α2 单产物字节恒等，
 * 保证 trust.json 零迁移。
 */
import { build as esbuild, type Plugin } from "esbuild";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { BuildDiagnostic } from "../../contract/events.js";

export interface BuildPluginOptions {
  /** 插件名（缓存文件名前缀，已在 manifest 层做过安全字符校验）。 */
  name: string;
  /** 入口 TS 的绝对路径。 */
  entry: string;
  /** 缓存目录（默认 node_modules/.cache/warpcode-plugins，已被 gitignore 覆盖）。 */
  cacheDir: string;
}

export interface BuildArtifact {
  /** 构建产物绝对路径（.mjs），调用方用 pathToFileURL 转 URL 后动态 import。 */
  outfile: string;
  /** 产物 sha256（hex）；信任记录绑定这个 hash 而非入口源文件。 */
  artifactHash: string;
}

/** 对构建产物算 sha256；任何字节变化都会改变信任判定。 */
function hashFile(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/**
 * 执行 host 半打包。esbuild 失败时原样抛 BuildFailure（含结构化诊断），
 * 由 loader 编排层捕获并投影 pluginLoadError，这里不吞错误。
 */
export async function buildPlugin(options: BuildPluginOptions): Promise<BuildArtifact> {
  const { name, entry, cacheDir } = options;
  // 取整避免浮点 mtime 进文件名；秒级以下的连续保存靠 mtime 单调递增区分。
  const mtimeMs = Math.round(statSync(entry).mtimeMs);
  const outfile = join(cacheDir, `${name}-${mtimeMs}.mjs`);

  mkdirSync(cacheDir, { recursive: true });
  await esbuild({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile,
    // 插件代码与宿主同 Node 版本，node 内置依赖 external 即可，无需打进 bundle。
    packages: "external",
    logLevel: "silent", // 错误经异常对象回传，避免 esbuild 直接打控制台。
  });

  return { outfile, artifactHash: hashFile(outfile) };
}

/**
 * 取 harness 自带 node_modules 的绝对路径，作为 client 半裸模块解析的兜底搜索目录。
 *
 * 必要性：esbuild 默认只从插件入口向上找 node_modules，而部件工作室的主场景是
 * 没有 node_modules 的孤立工作区（用户只是打开一个普通项目目录）。react/react-dom
 * 是 warpcode 的运行时依赖（package.json dependencies，非 devDependencies），
 * harness 安装目录里必然存在——把它追加为 nodePaths 后，插件工作区自带同名依赖时
 * 默认解析先命中，缺失时才落 harness 副本，作者显式锁的版本始终优先。
 *
 * 本文件在 src/ 与 dist/ 下的目录深度相同（src/v2/plugins/loader 与
 * dist/v2/plugins/loader），向上四级即包根；目录不存在（裁剪安装）时返回空表，
 * 退回 esbuild 默认行为，绝不构造一个不存在的路径喂给构建器。
 */
function harnessNodeModulesPaths(): string[] {
  // 先 dirname 取目录再上溯四级：直接对文件路径做 resolve 时，第一个 ".." 会被
  // 用来抵消文件名本身而非 loader 目录，数错层级会落到 src/ 上找不到 node_modules。
  const here = dirname(fileURLToPath(import.meta.url));
  const packageRoot = resolve(here, "../../../..");
  const dir = join(packageRoot, "node_modules");
  return existsSync(dir) ? [dir] : [];
}

/**
 * CSS 内联构建插件：把 .css 导入改写成"运行时注入 <style> 元素"的虚拟 JS 模块。
 *
 * esbuild 默认遇到 CSS 导入会另出一个同名 .css 产物，但构件路由只服务单个 .mjs，
 * 且沙箱 iframe 被 connect-src 'none' 封网，没有发第二个请求加载样式的资格——
 * 单文件是架构约束，不是审美选择。虚拟模块用 textContent 注入，不经过 HTML 解析，
 * 样式文本里即使含 </style> 也没有元素逃逸面；CSP 的 style-src 'unsafe-inline'
 * 已显式允许这种内联样式节点。
 */
const inlineCssPlugin: Plugin = {
  name: "warpcode-inline-css",
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, (args) => {
      const css = readFileSync(args.path, "utf8");
      // JSON.stringify 产出合法 JS 字符串字面量（引号/反斜杠/换行全部转义）。
      const contents = `const css = ${JSON.stringify(css)};
if (typeof document !== "undefined") {
  const style = document.createElement("style");
  style.setAttribute("data-warpcode-plugin-style", "1");
  style.textContent = css;
  document.head.appendChild(style);
}
`;
      return { contents, loader: "js" };
    });
  },
};

/**
 * 执行 client 半打包（β3）。与 host 半的三处刻意差异：
 * 1. platform:"browser"——产物要在 null-origin 沙箱 iframe 里跑，不许出现
 *    node 内置模块的 require；
 * 2. 不设 packages:"external"——浏览器里没有 node_modules 可解析，所有第三方
 *    依赖必须打进 bundle，缺依赖直接构建失败，比运行时白屏更容易定位；
 * 3. nodePaths 追加 harness node_modules + CSS 内联插件 + NODE_ENV 固定——
 *    孤立工作区也能打包 React 模板，产物保持单文件，且 React 等库的 process 分叉
 *    在浏览器里有确定取值（否则沙箱运行时直接 ReferenceError）。
 * 缓存破坏策略与 host 半一致（入口 mtime 进文件名），文件名带 -client- 中缀
 * 与 host 产物同目录共存而不碰撞。
 */
export async function buildClientPlugin(options: BuildPluginOptions): Promise<BuildArtifact> {
  const { name, entry, cacheDir } = options;
  const mtimeMs = Math.round(statSync(entry).mtimeMs);
  const outfile = join(cacheDir, `${name}-client-${mtimeMs}.mjs`);

  mkdirSync(cacheDir, { recursive: true });
  await esbuild({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "browser",
    outfile,
    // 见 harnessNodeModulesPaths：只追加兜底目录，不改变插件本地依赖的优先级。
    nodePaths: harnessNodeModulesPaths(),
    plugins: [inlineCssPlugin],
    define: {
      // platform browser 下没有 process 对象：React 等库按 process.env.NODE_ENV
      // 分叉开发/生产代码，不替换会在沙箱里 ReferenceError。固定 production 同时
      // 让 esbuild 裁掉 dev 分支，bundle 更小且没有开发告警噪声。
      "process.env.NODE_ENV": '"production"',
    },
    logLevel: "silent",
  });

  return { outfile, artifactHash: hashFile(outfile) };
}

/** realpath 只用于规范软链别名（macOS /tmp → /private/tmp 一类）；路径不存在时退回原串。 */
function tryRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * 把 esbuild 诊断里的文件路径裁成插件目录相对路径。
 *
 * esbuild 的 location.file 不保证是绝对路径——它相对 esbuild 进程的 cwd，
 * 因此先按 cwd 折算绝对路径，再做 realpath 规范（macOS 临时目录存在
 * /var → /private/var 软链别名，字符串前缀比较会被别名骗过）。
 * 插件目录之外的文件（node_modules 依赖、esbuild 内部虚拟文件等）归空串：
 * 诊断帧会经导线发到浏览器，回显磁盘绝对路径等于泄漏宿主机布局。
 * 统一折算成正斜杠，保证 Windows 上产出的 file 字段与 URL 路径形态一致。
 */
function toPluginRelative(file: string, pluginDir: string, cwd: string): string {
  const absoluteFile = isAbsolute(file) ? file : resolve(cwd, file);
  const normalizedFile = tryRealpath(absoluteFile).split(sep).join("/");
  // 依赖包内的诊断不归属插件源码：无论 node_modules 落在插件目录内还是工作区根，
  // 统一归空串，避免把包名/目录布局经诊断导线泄漏到浏览器。
  if (normalizedFile.split("/").includes("node_modules")) {
    return "";
  }
  const normalizedRoot = tryRealpath(pluginDir).split(sep).join("/").replace(/\/+$/, "");
  if (normalizedFile.startsWith(normalizedRoot + "/")) {
    return normalizedFile.slice(normalizedRoot.length + 1);
  }
  return "";
}

/**
 * 把任意构建错误归一化为编辑器可用的 BuildDiagnostic[]（β3）。
 *
 * 不做 esbuild BuildFailure 的类型导入——esbuild 不把该类挂为稳定运行时导出，
 * 这里沿用结构断言（errors 数组），与 α2 formatLoadError 的处置同源。
 * 坐标换算：esbuild 的 line 已是 1-based，column 是 0-based；契约统一 1-based，
 * 因此列号 +1，无定位信息的诊断统一给 0。
 * cwd 用于把 esbuild 的相对 file 折算成绝对路径，默认取进程 cwd；测试可显式注入，
 * 避免用 chdir 这种全局副作用来构造用例。
 * 非 BuildFailure（IO 错误、清单解析异常等）回退为单条无定位诊断，
 * 调用方因此永远拿到非空数组，不必在 UI 层再分叉"有/无诊断"两种渲染。
 */
export function normalizeBuildDiagnostics(
  error: unknown,
  pluginDir: string,
  target: "host" | "client",
  cwd: string = process.cwd(),
): BuildDiagnostic[] {
  const failures = (error as { errors?: unknown } | null | undefined)?.errors;
  if (Array.isArray(failures) && failures.length > 0) {
    return failures.map((raw) => {
      const failure = raw as {
        text?: unknown;
        location?: {
          file?: unknown;
          line?: unknown;
          column?: unknown;
          length?: unknown;
          lineText?: unknown;
        } | null;
      };
      const location = failure.location ?? undefined;
      const diagnostic: BuildDiagnostic = {
        file:
          location && typeof location.file === "string"
            ? toPluginRelative(location.file, pluginDir, cwd)
            : "",
        line: location && typeof location.line === "number" ? location.line : 0,
        column: location && typeof location.column === "number" ? location.column + 1 : 0,
        text:
          typeof failure.text === "string" && failure.text !== ""
            ? failure.text
            : "未知构建错误",
        target,
      };
      // 可选字段只在 esbuild 真给了值时出现，保持契约"省略即无此信息"的语义。
      if (location && typeof location.length === "number" && location.length > 0) {
        diagnostic.length = location.length;
      }
      if (location && typeof location.lineText === "string" && location.lineText !== "") {
        diagnostic.lineText = location.lineText;
      }
      return diagnostic;
    });
  }

  const text = error instanceof Error ? error.message : String(error);
  return [{ file: "", line: 0, column: 0, text, target }];
}

/**
 * 计算插件的联合信任 hash（β3）。
 *
 * host-only 分支直接复用 α2 的单产物算法——这不是"等价实现"，就是同一个函数
 * 调用，保证已信任插件在升级 β3 后算出的 hash 与 trust.json 存量记录字节恒等，
 * 不会触发重新询问（零迁移的机械锚点，测试有等值断言）。
 * 双半时按 host → client 固定顺序链式 update：顺序是信任协议的一部分，
 * 调换两半的拼接顺序会得到不同 hash（测试钉死），任一半字节变化同样漂移。
 */
export function joinArtifactHash(hostOutfile: string, clientOutfile?: string): string {
  if (clientOutfile === undefined) {
    return hashFile(hostOutfile);
  }
  return createHash("sha256")
    .update(readFileSync(hostOutfile))
    .update(readFileSync(clientOutfile))
    .digest("hex");
}
