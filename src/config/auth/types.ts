/**
 * auth.json 密钥存储的类型。
 *
 * 凭证联合类型定义在顶层 config/types.ts（Config 字段也引用它），这里 re-export
 * 并补充 store 本地使用的类型。
 */
export type { AuthFile, Credential } from "../types.js";

/** 写入凭证时的来源标记，目前仅用于日志/校验。 */
export type CredentialType = "api_key";
