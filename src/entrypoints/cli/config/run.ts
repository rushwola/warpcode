/**
 * `warpcode config` 子命令执行器。
 *
 * 所有配置读写都经 src/runtime/config.ts facade——本文件作为入口层，不能直接 import
 * src/config/（由 check:boundaries 强制）。写操作只落盘、不触达活 runtime，执行后提示重启。
 */
import type { ReadStream, WriteStream } from "node:tty";

import {
  getEffectiveConfig,
  globalConfigPath,
  initConfigTemplate,
  listProviders,
  projectConfigPath,
  setCredential,
  unsetCredential,
  type ProviderStatus,
  type ResolvedConfig,
} from "../../../runtime/index.js";
import { WarpcodeError } from "../../../utils/errors.js";
import { CONFIG_CLI_USAGE } from "./commands.js";
import type { ConfigSubcommand } from "./parser.js";

/**
 * 执行一条已解析的 config 子命令。
 *
 * @returns 进程退出码（0 成功，1 失败）
 */
export async function runConfigCommand(command: ConfigSubcommand): Promise<number> {
  switch (command.type) {
    case "init":
      return runInit(command.cwd, command.global, command.force);

    case "show":
      return runShow(command.cwd, command.global);

    case "set-key":
      return runSetKey(command.id);

    case "unset-key":
      return runUnsetKey(command.id);

    case "unknown":
      console.error(`warpcode config: ${command.reason}\n`);
      console.error(CONFIG_CLI_USAGE.usage);
      return 1;
  }
}

function runInit(cwd: string, global: boolean, force: boolean): number {
  try {
    const path = initConfigTemplate(cwd, { global, force });
    const scope = global ? "global" : "project";
    console.log(`✓ Created ${scope} config at: ${path}`);
    if (!force) {
      console.log("  Edit the file to set your model and providers, then add credentials:");
      console.log(global ? "  warpcode config set-key <provider-id>" : "  warpcode config set-key <provider-id>");
    }
    return 0;
  } catch (error) {
    // 已存在且未 --force：facade 抛 WarpcodeError，给出明确提示而不是堆栈。
    reportError(error);
    return 1;
  }
}

function runShow(cwd: string, _global: boolean): number {
  try {
    const config: ResolvedConfig = getEffectiveConfig(cwd);
    const providers = listProviders(cwd);

    console.log("Effective configuration");
    console.log("────────────────────────────────────────");
    console.log(`  model:      ${config.model || "(not set)"}`);
    console.log(`  providers:  ${providers.length}`);
    console.log("");
    console.log("Providers");
    for (const p of providers) {
      console.log(`  - ${formatProvider(p)}`);
    }
    console.log("");
    console.log("Features");
    console.log(`  memory:             ${yesno(config.features.memory)}`);
    console.log(`  todo:               ${yesno(config.features.todo)}`);
    console.log(`  hooks:              ${yesno(config.features.hooks)}`);
    console.log(`  projectInstructions: ${yesno(config.features.projectInstructions)}`);
    console.log(`  webSearch:          ${yesno(config.features.webSearch)}`);
    console.log("");
    console.log("Runtime");
    console.log(`  shell:         ${config.runtime.shell}`);
    console.log(`  contextWindow: ${config.runtime.contextWindow ?? "(model default)"}`);
    console.log(`  contextDebug:  ${yesno(config.runtime.contextDebug)}`);
    console.log("");
    console.log(`  project config: ${projectConfigPath(cwd)}`);
    console.log(`  global config:  ${globalConfigPath()}`);
    return 0;
  } catch (error) {
    reportError(error);
    return 1;
  }
}

function formatProvider(p: ProviderStatus): string {
  // keyless provider（本地 ollama 等）不需要密钥，中性显示；其余按是否有凭证区分。
  const cred = p.keyless ? "no key needed" : p.hasCredential ? "key set" : "NO KEY";
  // orphan = auth.json 里有 key 但 catalog/jsonc 都没定义该 provider，不能被 model 引用。
  const tag = p.orphan ? " [key only, no provider]" : p.builtin ? " [builtin]" : " [custom]";
  return `${p.id} (${p.name}) — ${cred}${tag}`;
}

async function runSetKey(id: string): Promise<number> {
  try {
    // 交互读密钥：不回显，避免肩窥；输入走 stdin 的 raw mode。
    const key = await promptHidden(`API key for "${id}": `);
    if (!key) {
      console.error("No key entered; aborting.");
      return 1;
    }
    setCredential(id, key);
    console.log(`✓ Stored credential for "${id}" in auth.json (permissions 0600).`);
    return 0;
  } catch (error) {
    reportError(error);
    return 1;
  }
}

function runUnsetKey(id: string): number {
  try {
    unsetCredential(id);
    console.log(`✓ Removed credential for "${id}" (if it existed).`);
    return 0;
  } catch (error) {
    reportError(error);
    return 1;
  }
}

/**
 * 在 TTY 上以不回显方式读取一行密钥。
 *
 * 非 TTY（管道/重定向）时退化为普通 readline：CI 场景下也能用 `echo KEY | warpcode config set-key`。
 * 这里直接操作 stdin/stdout，因为配置写入发生在 runtime 构造之前，没有可复用的 IO 抽象。
 */
async function promptHidden(prompt: string): Promise<string> {
  const stdin = process.stdin as ReadStream;
  const stdout = process.stdout as WriteStream;

  if (!stdin.isTTY || !stdout.isTTY) {
    // 非 TTY：从 stdin 读一行（不打提示到 stdout，避免污染管道）。
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk as Buffer);
      const text = Buffer.concat(chunks).toString("utf8");
      if (text.includes("\n")) break;
    }
    return Buffer.concat(chunks).toString("utf8").split(/\r?\n/)[0]!.trim();
  }

  stdout.write(prompt);
  return new Promise<string>((resolve) => {
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    let input = "";

    const onData = (data: Buffer): void => {
      const char = data.toString("utf8");
      switch (char) {
        case "\n":
        case "\r":
        case "":
          stdin.setRawMode(wasRaw);
          stdin.off("data", onData);
          stdout.write("\n");
          resolve(input.trim());
          return;
        case "": // Ctrl-C
          stdin.setRawMode(wasRaw);
          stdin.off("data", onData);
          stdout.write("\n");
          resolve("");
          return;
        case "": // backspace
          input = input.slice(0, -1);
          return;
        default:
          input += char;
      }
    };

    stdin.on("data", onData);
    stdin.resume();
  });
}

function yesno(value: boolean): string {
  return value ? "enabled" : "disabled";
}

function reportError(error: unknown): void {
  if (error instanceof WarpcodeError) {
    console.error(`✗ ${error.message}`);
    if (error.hint) console.error(`  hint: ${error.hint}`);
  } else {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`);
  }
}
