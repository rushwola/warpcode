/**
 * BodyClient：v2.1-L1 人体库 /api/bodies 路由的浏览器传输。
 *
 * 与 PluginFilesClient 同纪律：零 DOM、零 React、零 v2 内核引用，只用全局 fetch；
 * 类型按导线形状手抄结构副本（真身住在 loader/body-library，client 边界不可达）。
 * 错误按 {error:{name,message}} 信封重建并保留 name，调用方据此判分支。
 */

/** 人体库列表条目（结构副本，真身 StoredBody + manifest）。 */
export interface BodyLibraryEntryView {
  name: string;
  version: string;
  ref: string;
  manifest: {
    name: string;
    version: string;
    primaryMeridian: string;
    spiritSegment: string;
    persona?: { systemPrompt?: string; llm?: { providerId: string; model: string } };
  };
}

export interface StoredBodyView {
  name: string;
  version: string;
  ref: string;
}

export interface BodyReadinessView {
  missingProviders: string[];
  hasRequirements: boolean;
}

/** 与 PluginFilesClient 同款 fetch 包裹，规避 Web IDL 品牌检查。 */
export class BodyClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(baseUrl: string, fetchImpl?: typeof fetch) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchImpl =
      fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  }

  listBodies(): Promise<{ bodies: BodyLibraryEntryView[] }> {
    return this.getJson("/api/bodies") as Promise<{ bodies: BodyLibraryEntryView[] }>;
  }

  currentBinding(): Promise<{ body: string | null }> {
    return this.getJson("/api/bodies/current") as Promise<{ body: string | null }>;
  }

  createFromTemplate(templateId: string, name: string, version: string): Promise<StoredBodyView> {
    return this.sendJson("/api/bodies/from-template", { templateId, name, version }) as Promise<
      StoredBodyView
    >;
  }

  bind(ref: string): Promise<{ ok: true; ref: string }> {
    return this.sendJson("/api/bodies/bind", { ref }) as Promise<{ ok: true; ref: string }>;
  }

  readiness(ref: string): Promise<BodyReadinessView> {
    return this.getJson(`/api/bodies/${encodeURIComponent(ref)}/readiness`) as Promise<
      BodyReadinessView
    >;
  }

  /** 下载 .warpbody 字节，调用方触发浏览器保存。 */
  async exportArchive(ref: string): Promise<Blob> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/api/bodies/${encodeURIComponent(ref)}/export`,
    );
    if (!response.ok) throw await this.toError(response);
    return response.blob();
  }

  /** 上传 .warpbody 原始字节；服务端过 zip/拓扑/密钥三道关后落库。 */
  async importArchive(archive: Uint8Array): Promise<StoredBodyView> {
    const response = await this.fetchImpl(`${this.baseUrl}/api/bodies/import`, {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      // Blob 是 fetch BodyInit 的标准成员；slice 产出 ArrayBuffer 支撑的副本，
      // 规避新 TS 库里 Uint8Array<ArrayBufferLike>（含 SharedArrayBuffer 可能）不匹配 BlobPart。
      body: new Blob([archive.slice()]),
    });
    if (!response.ok) throw await this.toError(response);
    return (await response.json()) as StoredBodyView;
  }

  private async getJson(path: string): Promise<unknown> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`);
    if (!response.ok) throw await this.toError(response);
    return response.json();
  }

  private async sendJson(path: string, body: unknown): Promise<unknown> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw await this.toError(response);
    return response.json();
  }

  /** 信封解包：重建带 name 的 Error，让 UI 能按错误类名显示不同提示。 */
  private async toError(response: Response): Promise<Error> {
    let message = `HTTP ${response.status}`;
    let name = "Error";
    try {
      const data = (await response.json()) as { error?: { name?: string; message?: string } };
      if (data.error?.message) message = data.error.message;
      if (data.error?.name) name = data.error.name;
    } catch {
      // 非 JSON 错误体：保留状态码文案即可。
    }
    const error = new Error(message);
    error.name = name;
    return error;
  }
}
