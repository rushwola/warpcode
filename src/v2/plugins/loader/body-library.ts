/**
 * 人体库脏腑（v2.1-L1）：全局人体的管理门面，供 web 人体库页与 REST 路由调用。
 *
 * 与 pluginWorkspace 的分工：
 * - workspace 管"当前工作区 .warpcode/plugins 下的文件 CRUD"（β3 既有面）；
 * - bodyLibrary 管"全局人体的生命周期"（列表/新建/绑定/导入导出/就绪检查）。
 * 项目绑定（往 assembly.jsonc 写 {body} 引用）只允许本脏腑做——它是设置引用的
 * 唯一合法入口，workspace 的清单写操作在绑定态会被写保护拒绝，两者不冲突。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { BodyStore, BodyStoreError, type StoredBody } from "./body-store.js";
import { exportBody, importBody, BodyPackageError } from "./body-package.js";
import { instantiateBodyTemplate } from "./body-templates.js";
import { isBodyReference } from "./body-reference.js";
import { checkBodyReadiness } from "./body-persona.js";
import type { BodyManifest } from "./body-manifest.js";
import { SAFE_NAME_PATTERN } from "./manifest.js";

export interface BodyLibraryOptions {
  bodyStore: BodyStore;
  /** 项目装配清单路径；绑定人体就是往这里写 { "body": ref }。 */
  assemblyPath: string;
  /** 就绪检查用：provider id → 是否有凭证（接 credentials 脏腑）。 */
  hasCredential: (providerId: string) => boolean;
}

/** 人体库列表条目：存储元信息 + 清单摘要，web 不必再逐个读 body.jsonc。 */
export interface BodyLibraryEntry extends StoredBody {
  manifest: BodyManifest;
}

export class BodyLibraryError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "BodyLibraryError";
  }
}

export interface BodyLibraryZang {
  listBodies(): BodyLibraryEntry[];
  readBody(ref: string): BodyManifest;
  /** 从内置模板实例化一个新人体入库；模板只读，产出独立副本。 */
  createFromTemplate(templateId: string, identity: { name: string; version: string }): StoredBody;
  /** 把人体绑定到当前工作区（写项目引用），随后调用方负责触发全量重装载。 */
  bindWorkspace(ref: string): { ok: true; ref: string };
  /** 当前工作区绑定的人体引用；未绑定返回 undefined。 */
  currentBinding(): string | undefined;
  /** 导入 .warpbody 字节：校验通过后落全局库，返回入库结果。 */
  importArchive(archive: Uint8Array): StoredBody;
  /** 导出 .warpbody 字节，供浏览器下载。 */
  exportArchive(ref: string): Buffer;
  /** 凭证就绪检查（透传 body-persona，绑定态之外也允许查询任意人体）。 */
  readiness(ref: string): { missingProviders: string[] };
}

export function createBodyLibrary(options: BodyLibraryOptions): BodyLibraryZang {
  const { bodyStore, assemblyPath, hasCredential } = options;

  function assertIdentity(name: string, version: string): void {
    if (!SAFE_NAME_PATTERN.test(name)) {
      throw new BodyLibraryError("bad_name", `人体名非法："${name}"`);
    }
    if (typeof version !== "string" || version.trim() === "") {
      throw new BodyLibraryError("bad_version", "人体版本必须是非空字符串");
    }
  }

  return {
    listBodies() {
      return bodyStore.listBodies().map((stored) => ({
        ...stored,
        manifest: bodyStore.readManifest(stored.ref),
      }));
    },

    readBody(ref) {
      return bodyStore.readManifest(ref);
    },

    createFromTemplate(templateId, identity) {
      assertIdentity(identity.name, identity.version);
      let manifest;
      try {
        manifest = instantiateBodyTemplate(templateId, identity);
      } catch (error) {
        // 统一错误体系：路由只认识 BodyLibraryError，裸 Error 会被映成 500（伪装成服务端故障）。
        throw new BodyLibraryError(
          "unknown_template",
          error instanceof Error ? error.message : String(error),
        );
      }
      // 新人体初始不带插件文件，只落 body.jsonc；后续创作经工作室写入人体目录。
      return bodyStore.saveManifest(manifest);
    },

    bindWorkspace(ref) {
      // 先确认人体存在，避免把悬空引用写进项目清单。
      bodyStore.resolve(ref);
      mkdirSync(dirname(assemblyPath), { recursive: true });
      // 规范 JSONC（无注释需求，引用形态就是一行）；整文件替换语义等同 applyTemplate。
      writeFileSync(assemblyPath, JSON.stringify({ body: ref }, null, 2) + "\n", "utf8");
      return { ok: true as const, ref };
    },

    currentBinding() {
      if (!existsSync(assemblyPath)) return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(assemblyPath, "utf8"));
      } catch {
        // 旧三段清单/坏文件都视为"未绑定人体"，不在这里抛——装配加载有自己的错误通道。
        return undefined;
      }
      return isBodyReference(parsed) ? parsed.body : undefined;
    },

    importArchive(archive) {
      // importBody 已完成 zip 校验/布局白名单/拓扑校验/密钥扫描，失败抛 BodyPackageError。
      const imported = importBody(archive);
      try {
        return bodyStore.saveBodyWithFiles(imported.manifest, imported.files);
      } catch (error) {
        // BodyStoreError 自带语义 code（already_exists/not_found/bad_path），
        // 必须原样传播，路由才能映出 409/404/400；只包装真正意外的错误。
        if (error instanceof BodyPackageError || error instanceof BodyStoreError) throw error;
        throw new BodyLibraryError(
          "save_failed",
          `人体落库失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },

    exportArchive(ref) {
      const manifest = bodyStore.readManifest(ref);
      const files = bodyStore.readBodyFiles(ref);
      return exportBody({ manifest, files });
    },

    readiness(ref) {
      const manifest = bodyStore.readManifest(ref);
      return checkBodyReadiness(manifest, hasCredential);
    },
  };
}
