/**
 * VSCode extension configuration helpers.
 *
 * Reads model/baseUrl from VSCode settings and API key from SecretStorage,
 * then mirrors them into process.env.WARPCODE_* so the existing runtime
 * bootstrap (which reads env vars) works unchanged.
 */

import * as vscode from "vscode";

const CONFIG_SECTION = "warpcode";

export interface WarpcodeConfig {
  model: string;
  baseUrl: string;
  apiKey: string;
}

/**
 * Read non-secret config from VSCode settings.
 */
export function readSettings(): Pick<WarpcodeConfig, "model" | "baseUrl"> {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  return {
    model: (cfg.get<string>("model") ?? "").trim(),
    baseUrl: (cfg.get<string>("baseUrl") ?? "").trim(),
  };
}

/**
 * Read API key from SecretStorage (encrypted at rest by VSCode).
 */
export async function readApiKey(
  secrets: vscode.SecretStorage,
): Promise<string> {
  return (await secrets.get("warpcode.apiKey")) ?? "";
}

/**
 * Persist API key to SecretStorage.
 */
export async function writeApiKey(
  secrets: vscode.SecretStorage,
  value: string,
): Promise<void> {
  if (value) {
    await secrets.store("warpcode.apiKey", value);
  } else {
    await secrets.delete("warpcode.apiKey");
  }
}

/**
 * Collect settings + secret and write them to process.env so the runtime
 * bootstrap (src/config/env.ts) picks them up. Returns true if all required
 * values are present.
 */
export async function ensureEnv(secrets: vscode.SecretStorage): Promise<boolean> {
  const { model, baseUrl } = readSettings();
  const apiKey = await readApiKey(secrets);

  if (model) process.env.WARPCODE_MODEL = model;
  if (baseUrl) process.env.WARPCODE_BASE_URL = baseUrl;
  if (apiKey) process.env.WARPCODE_API_KEY = apiKey;

  return Boolean(model && baseUrl && apiKey);
}

/**
 * Returns true if all required configuration is present (used to decide
 * whether to show the setup wizard).
 */
export async function isConfigured(
  secrets: vscode.SecretStorage,
): Promise<boolean> {
  const { model, baseUrl } = readSettings();
  const apiKey = await readApiKey(secrets);
  return Boolean(model && baseUrl && apiKey);
}
