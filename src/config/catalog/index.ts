/**
 * 内置 Provider Catalog 注册表。
 *
 * 收录确认走 OpenAI-compatible 协议的常见服务（见 design v0.21 §5.2）。
 * openrouter/groq 这类模型市场/快速迭代服务只提供 baseURL 和 key 环境变量，
 * 不假装模型清单完整——模型由用户在 warpcode.jsonc 里声明。
 */
import type { CatalogProvider } from "./types.js";
import { openaiCatalog } from "./openai.js";
import { openrouterCatalog } from "./openrouter.js";
import { deepseekCatalog } from "./deepseek.js";
import { groqCatalog } from "./groq.js";
import { ollamaCatalog } from "./ollama.js";

export type { CatalogProvider, CatalogModel } from "./types.js";

const ALL_CATALOGS: CatalogProvider[] = [
  openaiCatalog,
  openrouterCatalog,
  deepseekCatalog,
  groqCatalog,
  ollamaCatalog,
];

const CATALOG_BY_ID: ReadonlyMap<string, CatalogProvider> = new Map(
  ALL_CATALOGS.map((c) => [c.id, c]),
);

/** 返回所有内置 catalog provider。 */
export function listCatalogProviders(): readonly CatalogProvider[] {
  return ALL_CATALOGS;
}

/** 按 id 查找内置 catalog provider；找不到返回 undefined（即用户自定义 provider）。 */
export function getCatalogProvider(id: string): CatalogProvider | undefined {
  return CATALOG_BY_ID.get(id);
}
