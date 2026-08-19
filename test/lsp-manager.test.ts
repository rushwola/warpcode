import { afterEach, describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { LspManager } from "../src/lsp/manager.js";
import type { LspServer } from "../src/lsp/types.js";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(here, "fixtures", "lsp-server", "server.mjs");

/** 构造一个把 .ts 路由到 fixture server 的 LspServer（root = 临时目录）。 */
function fixtureServer(rootDir: string): LspServer {
  return {
    id: "fixture",
    name: "Fixture",
    extensions: [".ts"],
    root: () => rootDir,
    spawn: () => ({ command: process.execPath, args: [FIXTURE] }),
  };
}

describe("LspManager", () => {
  const managers: LspManager[] = [];
  afterEach(async () => {
    for (const m of managers.splice(0)) await m.dispose();
  });
  function track(m: LspManager) {
    managers.push(m);
    return m;
  }

  it("按扩展名路由并缓存同一个 (root,serverId) client", async () => {
    const dir = await mkdtemp(join(tmpdir(), "warpcode-mgr-"));
    try {
      const m = track(new LspManager({ servers: [fixtureServer(dir)], workspaceRoot: dir }));
      const a = await m.getClients(join(dir, "a.ts"));
      const b = await m.getClients(join(dir, "b.ts"));
      expect(a).toHaveLength(1);
      expect(b).toHaveLength(1);
      // 同 root + 同 server → 同一 client 实例。
      expect(a[0]).toBe(b[0]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("扩展名不匹配的文件不返回 client", async () => {
    const dir = await mkdtemp(join(tmpdir(), "warpcode-mgr-"));
    try {
      const m = track(new LspManager({ servers: [fixtureServer(dir)], workspaceRoot: dir }));
      const clients = await m.getClients(join(dir, "readme.md"));
      expect(clients).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("root() 返回 undefined 时不启动该 server", async () => {
    const dir = await mkdtemp(join(tmpdir(), "warpcode-mgr-"));
    try {
      const server: LspServer = { ...fixtureServer(dir), root: () => undefined };
      const m = track(new LspManager({ servers: [server], workspaceRoot: dir }));
      expect(await m.getClients(join(dir, "a.ts"))).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("hover 端到端：didOpen 后返回 server 结果", async () => {
    const dir = await mkdtemp(join(tmpdir(), "warpcode-mgr-"));
    try {
      const file = join(dir, "sample.ts");
      await writeFile(file, "const fortyTwo = 42;\n", "utf8");
      const m = track(new LspManager({ servers: [fixtureServer(dir)], workspaceRoot: dir }));
      await m.touchFile(file, "const fortyTwo = 42;\n");
      const hovers = await m.hover(file, 0, 6);
      expect(hovers.length).toBeGreaterThan(0);
      expect(hovers[0].text).toContain("fortyTwo");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("二进制缺失时标记 broken，后续调用不反复 spawn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "warpcode-mgr-"));
    try {
      const server: LspServer = {
        ...fixtureServer(dir),
        spawn: () => ({ command: "definitely-not-a-real-binary-xyz", args: [] }),
        installHint: "install it",
      };
      const m = track(new LspManager({ servers: [server], workspaceRoot: dir }));
      expect(await m.getClients(join(dir, "a.ts"))).toHaveLength(0);
      // 第二次应直接走 broken 短路，不再尝试。
      expect(await m.getClients(join(dir, "a.ts"))).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enabled:false 总开关：不路由/spawn，但 listStatuses 列出全部置灰 server", async () => {
    const dir = await mkdtemp(join(tmpdir(), "warpcode-mgr-"));
    try {
      const m = track(new LspManager({
        servers: [fixtureServer(dir)],
        workspaceRoot: dir,
        enabled: false,
      }));
      // 即使扩展名匹配也不返回 client，不会 spawn 任何进程。
      expect(await m.getClients(join(dir, "a.ts"))).toHaveLength(0);
      expect(m.hasServerForFile(join(dir, "a.ts"))).toBe(false);

      const statuses = m.listStatuses();
      expect(statuses).toHaveLength(1);
      expect(statuses[0].status).toBe("disabled");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("二进制缺失的 server 持续显示 error（不会退回 starting 从 UI 消失）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "warpcode-mgr-"));
    try {
      const server: LspServer = {
        ...fixtureServer(dir),
        spawn: () => ({ command: "definitely-not-a-real-binary-xyz", args: [] }),
        installHint: "install it",
      };
      const m = track(new LspManager({ servers: [server], workspaceRoot: dir }));
      // 先触发一次失败，再让另一个 server 状态变化驱动重新快照（这里直接调用 listStatuses
      // 模拟广播路径）。失败 server 应仍显示 error，而不是退回无 root 的 starting。
      await m.getClients(join(dir, "a.ts"));
      const view = m.listStatuses().find((s) => s.id === "fixture")!;
      expect(view.status).toBe("error");
      expect(view.error).toContain("command not found");
      expect(view.installHint).toBe("install it");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("disabledServers 元数据以 disabled 状态出现在 listStatuses", () => {
    const dir = "/tmp/warpcode-mgr-fake";
    const m = track(new LspManager({
      servers: [fixtureServer(dir)],
      workspaceRoot: dir,
      disabledServers: [{ id: "gopls", name: "Go", extensions: [".go"], scope: "builtin", installHint: "install gopls" }],
    }));
    const statuses = m.listStatuses();
    const gopls = statuses.find((s) => s.id === "gopls")!;
    expect(gopls.status).toBe("disabled");
    expect(gopls.builtin).toBe(true);
    expect(gopls.extensions).toContain(".go");
    // 启用中的 fixture server 仍是 starting（未触发）。
    expect(statuses.find((s) => s.id === "fixture")!.status).toBe("starting");
  });

  describe("握手失败 -> npx 降级重试", () => {
    /** spawn 指向立刻退出的进程（二进制存在但 initialize 必然失败）。 */
    function failingServer(rootDir: string, fallbackFails: boolean): LspServer {
      return {
        ...fixtureServer(rootDir),
        // node -e "process.exit(1)"：进程能 spawn、握手必失败，模拟"依赖缺失/版本不兼容"。
        spawn: () => ({ command: process.execPath, args: ["-e", "process.exit(1)"] }),
        npxFallback: () =>
          fallbackFails
            ? { command: process.execPath, args: ["-e", "process.exit(1)"] }
            : { command: process.execPath, args: [FIXTURE] },
      };
    }

    it("握手失败后用 npxFallback 重试成功，client 带 degraded 标记", async () => {
      const dir = await mkdtemp(join(tmpdir(), "warpcode-mgr-"));
      try {
        const m = track(new LspManager({ servers: [failingServer(dir, false)], workspaceRoot: dir }));
        const clients = await m.getClients(join(dir, "a.ts"));
        expect(clients).toHaveLength(1);
        // 降级重试成功的 client 与快照都带 degraded 标记。
        const view = m.listStatuses().find((s) => s.id === "fixture")!;
        expect(view.status).toBe("ready");
        expect(view.degraded).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("降级也失败时入 broken，后续调用不再 spawn", async () => {
      const dir = await mkdtemp(join(tmpdir(), "warpcode-mgr-"));
      try {
        let spawns = 0;
        const server: LspServer = {
          ...failingServer(dir, true),
          spawn: () => {
            spawns += 1;
            return { command: process.execPath, args: ["-e", "process.exit(1)"] };
          },
        };
        const m = track(new LspManager({ servers: [server], workspaceRoot: dir }));
        expect(await m.getClients(join(dir, "a.ts"))).toHaveLength(0);
        expect(await m.getClients(join(dir, "a.ts"))).toHaveLength(0);
        // 两次失败（初次 + 降级）只发生在一个 getClients 里；第二次调用走 broken 短路。
        expect(spawns).toBe(1);
        expect(m.listStatuses().find((s) => s.id === "fixture")!.status).toBe("error");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("没有 npxFallback 的 server 握手失败直接入 broken", async () => {
      const dir = await mkdtemp(join(tmpdir(), "warpcode-mgr-"));
      try {
        const server: LspServer = {
          ...fixtureServer(dir),
          spawn: () => ({ command: process.execPath, args: ["-e", "process.exit(1)"] }),
        };
        const m = track(new LspManager({ servers: [server], workspaceRoot: dir }));
        expect(await m.getClients(join(dir, "a.ts"))).toHaveLength(0);
        expect(await m.getClients(join(dir, "a.ts"))).toHaveLength(0);
        expect(m.listStatuses().find((s) => s.id === "fixture")!.status).toBe("error");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});
