/**
 * LSP 常驻服务（runtime/lsp.ts）attach 模型测试（v1.1.1 动态开关重构）。
 *
 * 覆盖：
 *   - start() 后总开关开 → attach 立即注册 `lsp` 工具；getManager() 返回 manager；
 *   - 总开关关时 attach 不注册工具，getManager() 返回 null，createLspTool 报禁用；
 *   - reloadFromConfig 总开关 on→off / off→on 跳变 → 对附件 live 地 unregister/register，
 *     并触发 onEnabledChanged；
 *   - per-server 开关（不动 features.lsp）reload 后不触发 onEnabledChanged、工具仍在；
 *   - detach 注销工具，不影响 service / 其他附件；
 *   - list() 在 manager 存在时返回 server 视图（禁用态也列出）。
 *
 * 隔离：loadConfig 读 ~/.warpcode/warpcode.jsonc 与项目 .warpcode/warpcode.jsonc，
 * 这里把 HOME 指向临时目录并在 cwd 写项目配置，与 lsp-config.test.ts 同法（设置 HOME 后
 * 再动态 import，避免模块求值期缓存到开发者本机 HOME）。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ToolRegistry } from "../src/tools/registry.js";
// 顶层 import 触发 config/env.ts 的模块级 .env 加载（在 beforeEach 之前），否则首次
// makeService 才 import loader 会把 repo 根 .env 里的 WARPCODE_MODEL 灌回 process.env，
// 冲掉 beforeEach 的清理。
import "../src/config/loader.js";

// WARPCODE_MODEL 可能来自开发者 shell（旧值未必是 provider/model 形态），测试里强制清掉，
// 否则 applyEnvOverrides 会用它覆盖项目配置并在 validateModelRefs 抛错。
const ENV_KEYS = ["WARPCODE_DISABLE_LSP", "WARPCODE_MODEL", "HOME"];
let tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function makeProject(configText: string): { cwd: string; home: string } {
  const home = mkdtempSync(join(tmpdir(), "warpcode-lsp-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "warpcode-lsp-project-"));
  tempDirs.push(home, cwd);
  process.env.HOME = home;
  mkdirSync(join(cwd, ".warpcode"), { recursive: true });
  writeFileSync(join(cwd, ".warpcode", "warpcode.jsonc"), configText);
  return { cwd, home };
}

async function makeService(cwd: string) {
  const { createLspService } = await import("../src/runtime/lsp.js");
  const service = createLspService(cwd);
  await service.start();
  return service;
}

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  // 清掉开发者 shell 里可能存在的覆盖项，保证 loadConfig 只读临时 HOME 下的配置。
  delete process.env.WARPCODE_MODEL;
  delete process.env.WARPCODE_DISABLE_LSP;
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

// 一个最小的自定义 server（不会被 spawn，因为不触发路由），让 list() 非空。
const CUSTOM_SERVER = `{
  "model": "openai/gpt-4",
  "lsp": {
    "servers": {
      "pyright": { "command": "pyright-langserver", "args": ["--stdio"], "extensions": [".py"] }
    }
  }
}`;

describe("LspService attach 模型", () => {
  it("开启态：start 后 attach 立即注册 lsp 工具，getManager 返回 manager", async () => {
    const { cwd } = makeProject(CUSTOM_SERVER);
    const service = await makeService(cwd);
    expect(service.getManager()).not.toBeNull();

    const tools = new ToolRegistry();
    const attachment = service.attach(tools);
    expect(tools.get("lsp")).toBeDefined();

    // 工具被调用时能拿到 manager（这里只验证 getManager 非空；不真跑 LSP）。
    expect(service.getManager()).not.toBeNull();

    attachment.detach();
    expect(tools.get("lsp")).toBeUndefined();
    await service.stop();
  });

  it("关闭态：attach 不注册工具，getManager 返回 null", async () => {
    const { cwd } = makeProject(`{
      "model": "openai/gpt-4",
      "features": { "lsp": false }
    }`);
    const service = await makeService(cwd);
    expect(service.getManager()).toBeNull();

    const tools = new ToolRegistry();
    const attachment = service.attach(tools);
    expect(tools.get("lsp")).toBeUndefined();

    // list 仍能列出（禁用态展示用 manager）。
    expect(Array.isArray(service.list())).toBe(true);

    attachment.detach();
    await service.stop();
  });

  it("总开关 on→off：reload 后注销工具并触发 onEnabledChanged(false)", async () => {
    const { cwd } = makeProject(CUSTOM_SERVER);
    const service = await makeService(cwd);
    const tools = new ToolRegistry();
    const attachment = service.attach(tools);
    expect(tools.get("lsp")).toBeDefined();

    const changes: boolean[] = [];
    attachment.setListeners({ onEnabledChanged: (enabled) => changes.push(enabled) });

    // 改配置：关掉总开关。
    writeFileSync(
      join(cwd, ".warpcode", "warpcode.jsonc"),
      `{ "model": "openai/gpt-4", "features": { "lsp": false } }`,
    );
    await service.reloadFromConfig();

    expect(tools.get("lsp")).toBeUndefined();
    expect(service.getManager()).toBeNull();
    expect(changes).toEqual([false]);

    attachment.detach();
    await service.stop();
  });

  it("总开关 off→on：reload 后注册工具并触发 onEnabledChanged(true)，getManager 恢复", async () => {
    const { cwd } = makeProject(`{
      "model": "openai/gpt-4",
      "features": { "lsp": false }
    }`);
    const service = await makeService(cwd);
    const tools = new ToolRegistry();
    const attachment = service.attach(tools);
    expect(tools.get("lsp")).toBeUndefined();

    const changes: boolean[] = [];
    attachment.setListeners({ onEnabledChanged: (enabled) => changes.push(enabled) });

    writeFileSync(join(cwd, ".warpcode", "warpcode.jsonc"), CUSTOM_SERVER);
    await service.reloadFromConfig();

    expect(tools.get("lsp")).toBeDefined();
    expect(service.getManager()).not.toBeNull();
    expect(changes).toEqual([true]);

    attachment.detach();
    await service.stop();
  });

  it("per-server 变更（总开关不变）：reload 不触发 onEnabledChanged、工具仍在", async () => {
    const { cwd } = makeProject(CUSTOM_SERVER);
    const service = await makeService(cwd);
    const tools = new ToolRegistry();
    const attachment = service.attach(tools);
    let called = false;
    attachment.setListeners({ onEnabledChanged: () => { called = true; } });

    // 改 per-server：加一个 extensions，不动 features.lsp。
    writeFileSync(
      join(cwd, ".warpcode", "warpcode.jsonc"),
      `{
        "model": "openai/gpt-4",
        "lsp": {
          "servers": {
            "pyright": { "command": "pyright-langserver", "args": ["--stdio"], "extensions": [".py", ".pyi"] }
          }
        }
      }`,
    );
    await service.reloadFromConfig();

    expect(called).toBe(false);
    expect(tools.get("lsp")).toBeDefined();
    expect(service.getManager()).not.toBeNull();

    attachment.detach();
    await service.stop();
  });

  it("detach 不影响 service 与其他附件", async () => {
    const { cwd } = makeProject(CUSTOM_SERVER);
    const service = await makeService(cwd);
    const toolsA = new ToolRegistry();
    const toolsB = new ToolRegistry();
    const attA = service.attach(toolsA);
    const attB = service.attach(toolsB);
    expect(toolsA.get("lsp")).toBeDefined();
    expect(toolsB.get("lsp")).toBeDefined();

    attA.detach();
    expect(toolsA.get("lsp")).toBeUndefined();
    expect(toolsB.get("lsp")).toBeDefined();
    // service 自身的 manager 不受附件 detach 影响。
    expect(service.getManager()).not.toBeNull();

    attB.detach();
    await service.stop();
  });
});
