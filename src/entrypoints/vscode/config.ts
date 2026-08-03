/**
 * VSCode extension configuration helpers.
 *
 * Configuration priority (highest first):
 *   1. VSCode settings + SecretStorage (encrypted, most secure)
 *   2. ~/.warpcode/.env (shared with the CLI; convenient for users who
 *      already configured Warpcode outside VSCode)
 *
 * Values are mirrored into process.env.WARPCODE_* so the existing runtime
 * bootstrap (which reads env vars) works unchanged.
 */

import * as vscode from "vscode";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const CONFIG_SECTION = "warpcode";

export interface WarpcodeConfig {
  model: string;
  baseUrl: string;
  apiKey: string;
}

/**
 * Read ~/.warpcode/.env if present and parse KEY=VALUE lines.
 * Returns an empty object if the file doesn't exist or is unreadable.
 */
function readDotEnv(): Record<string, string> {
  const result: Record<string, string> = {};
  try {
    const envPath = join(homedir(), ".warpcode", ".env");
    const content = readFileSync(envPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq < 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      // Strip surrounding quotes
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      result[key] = value;
    }
  } catch {
    // File doesn't exist or can't be read — that's fine.
  }
  return result;
}

/**
 * Collect configuration from VSCode settings first, falling back to
 * ~/.warpcode/.env for any missing values.
 */
export async function readConfig(
  secrets: vscode.SecretStorage,
): Promise<WarpcodeConfig> {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const settings: Partial<WarpcodeConfig> = {
    model: (cfg.get<string>("model") ?? "").trim(),
    baseUrl: (cfg.get<string>("baseUrl") ?? "").trim(),
  };
  const secretApiKey = (await secrets.get("warpcode.apiKey")) ?? "";

  const dotenv = readDotEnv();

  return {
    model: settings.model || dotenv.WARPCODE_MODEL || "",
    baseUrl: settings.baseUrl || dotenv.WARPCODE_BASE_URL || "",
    apiKey: secretApiKey || dotenv.WARPCODE_API_KEY || "",
  };
}

/**
 * Read API key from SecretStorage (encrypted at rest by VSCode).
 * Exposed for the setup form's save flow.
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
 * Collect config (VSCode settings + ~/.warpcode/.env fallback) and write
 * them to process.env so the runtime bootstrap (src/config/env.ts) picks
 * them up. Returns true if all required values are present.
 */
export async function ensureEnv(secrets: vscode.SecretStorage): Promise<boolean> {
  const { model, baseUrl, apiKey } = await readConfig(secrets);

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
  const { model, baseUrl, apiKey } = await readConfig(secrets);
  return Boolean(model && baseUrl && apiKey);
}
