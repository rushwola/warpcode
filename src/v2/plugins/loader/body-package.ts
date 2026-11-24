/**
 * `.warpbody` 打包/解包（v2.1-L1）：人体的可分享容器。
 *
 * 容器布局（zip 内平面路径）：
 *   body.jsonc                 人体清单（唯一根文件）
 *   plugins/<name>/...         随包 file 插件源码
 *
 * 纪律：
 * - 本模块只做字节↔结构的纯转换，不碰磁盘；落全局库是 BodyStore、HTTP 上传是路由的职责；
 * - 导入的是**不可信输入**：复用 zip 层的路径/炸弹防线后，再做三道本层检查——
 *   布局白名单（body.jsonc + plugins/**）、拓扑校验（validateBody）、密钥静态扫描；
 * - 密钥绝不进包是硬红线：导出前先扫描，命中即拒，不能等导入侧兜底（自己产的包先干净）。
 */
import { checkArchivePath, createZip, readZip, ZipError, type ZipFile } from "./zip.js";
import { validateBody } from "./body-validate.js";
import type { BodyManifest } from "./body-manifest.js";

export class BodyPackageError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BodyPackageError";
  }
}

/** 文件名级封禁：这些文件出现即判定为密钥泄露，不看内容（降低绕过面）。 */
const FORBIDDEN_FILE_PATTERNS: RegExp[] = [
  /(^|\/)auth\.json$/i,
  /(^|\/)credentials\.json$/i,
  /(^|\/)\.env(\..*)?$/i,
  /(^|\/)id_rsa(\.pub)?$/i,
  /\.(pem|key|p12|pfx|keystore)$/i,
];

/**
 * 内容级密钥特征。只收"高置信、低误报"的模式：
 * 通用赋值正则要求带引号且值有足够长度，注释里提到 token 一词不会命中。
 */
const SECRET_CONTENT_PATTERNS: { code: string; pattern: RegExp }[] = [
  { code: "private_key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { code: "openai_key", pattern: /sk-[A-Za-z0-9_-]{20,}/ },
  { code: "github_token", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/ },
  { code: "slack_token", pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/ },
  { code: "google_api_key", pattern: /AIza[0-9A-Za-z_-]{20,}/ },
  {
    code: "secret_assignment",
    // apiKey/api_key/secret/token/password 后跟字符串字面量，值至少 8 位且非占位符。
    pattern:
      /(?:api[_-]?key|secret|token|password)\s*[:=]\s*["'][A-Za-z0-9+/_\-.]{8,}["']/i,
  },
];

export interface SecretFinding {
  path: string;
  code: string;
}

/** 扫描归档条目里的密钥；二进制文件（含 NUL）跳过，只检查文本。 */
export function scanForSecrets(files: readonly ZipFile[]): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const file of files) {
    for (const pattern of FORBIDDEN_FILE_PATTERNS) {
      if (pattern.test(file.path)) findings.push({ path: file.path, code: "forbidden_file" });
    }
    if (file.data.includes(0)) continue; // 二进制：内容模式只对文本有意义。
    const text = Buffer.from(file.data).toString("utf8");
    for (const { code, pattern } of SECRET_CONTENT_PATTERNS) {
      if (pattern.test(text)) findings.push({ path: file.path, code });
    }
  }
  return findings;
}

/** 人体包内路径白名单：根 body.jsonc 与 plugins/ 子树，其他一律拒收。 */
function assertPackagePath(path: string): void {
  const problem = checkArchivePath(path);
  if (problem) throw new BodyPackageError("bad_path", `包内路径 "${path}" 非法：${problem}`);
  if (path !== "body.jsonc" && !path.startsWith("plugins/")) {
    throw new BodyPackageError(
      "bad_layout",
      `包内只允许 body.jsonc 与 plugins/ 子树，发现越界文件 "${path}"`,
    );
  }
}

/** 打包输入：清单 + 插件文件（路径相对人体根，如 plugins/my-tools/index.ts）。 */
export interface BodyExportInput {
  manifest: BodyManifest;
  files: readonly ZipFile[];
}

/** 导出人体为 .warpbody 字节。 */
export function exportBody(input: BodyExportInput): Buffer {
  // 先校验再打包：坏人体不该成为可分享产物。
  const issues = validateBody(input.manifest);
  if (issues.length > 0) {
    throw new BodyPackageError(
      "invalid_body",
      `人体清单校验失败：\n  - ${issues.map((i) => `${i.path} [${i.code}]：${i.message}`).join("\n  - ")}`,
    );
  }

  const allFiles: ZipFile[] = [
    { path: "body.jsonc", data: Buffer.from(JSON.stringify(input.manifest, null, 2), "utf8") },
    ...input.files,
  ];
  for (const file of allFiles) assertPackagePath(file.path);

  // 自己产的包先干净：密钥扫描是导出硬红线，不留给导入侧。
  const findings = scanForSecrets(allFiles);
  if (findings.length > 0) {
    throw new BodyPackageError(
      "secret_detected",
      `导出被拒：检测到疑似密钥 ${findings.map((f) => `${f.path}(${f.code})`).join(", ")}；密钥只能经 credentials 配置，不能进人体包`,
    );
  }
  return createZip(allFiles);
}

export interface ImportedBody {
  manifest: BodyManifest;
  /** 包内插件文件（路径形如 plugins/<name>/index.ts），调用方负责落盘与后续构建。 */
  files: ZipFile[];
}

/** 解包并完整校验一个 .warpbody；任何一关不过都抛 BodyPackageError，不返回部分结果。 */
export function importBody(archive: Uint8Array): ImportedBody {
  let entries: ZipFile[];
  try {
    entries = readZip(archive);
  } catch (error) {
    if (error instanceof ZipError) {
      throw new BodyPackageError("bad_archive", `压缩包无法读取 [${error.code}]：${error.message}`);
    }
    throw error;
  }

  for (const entry of entries) assertPackagePath(entry.path);

  const manifestEntry = entries.find((e) => e.path === "body.jsonc");
  if (!manifestEntry) {
    throw new BodyPackageError("missing_manifest", "包内缺少根文件 body.jsonc");
  }
  const files = entries.filter((e) => e !== manifestEntry);

  let manifest: BodyManifest;
  try {
    manifest = JSON.parse(Buffer.from(manifestEntry.data).toString("utf8")) as BodyManifest;
  } catch {
    throw new BodyPackageError("bad_manifest", "body.jsonc 不是合法 JSON");
  }

  // 拓扑不变量在导入期就拦，坏包不必落盘、不必等装载才暴露。
  const issues = validateBody(manifest, manifest.templates);
  if (issues.length > 0) {
    throw new BodyPackageError(
      "invalid_body",
      `人体清单校验失败：\n  - ${issues.map((i) => `${i.path} [${i.code}]：${i.message}`).join("\n  - ")}`,
    );
  }

  const findings = scanForSecrets(entries);
  if (findings.length > 0) {
    throw new BodyPackageError(
      "secret_detected",
      `导入被拒：包内检测到疑似密钥 ${findings.map((f) => `${f.path}(${f.code})`).join(", ")}`,
    );
  }

  return { manifest, files };
}
