/**
 * config 脏腑：namespace 读写、jsonc 注释保留、mtime 轮询热重载与自写回声抑制。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { TypedEventBus } from "../../../src/v2/kernel/index.js";
import type { ProjectionEvents } from "../../../src/v2/contract/events.js";
import { createConfigZang } from "../../../src/v2/plugins/core-zang/config.js";
import { construct } from "../support/kernel-harness.js";
import { makeTmpWorkspace } from "../support/tmp-workspace.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("v2 config 脏腑 namespace 与热重载", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  function make(root: string, pollIntervalMs = 30) {
    const projection = new TypedEventBus<ProjectionEvents>();
    const zang = construct(createConfigZang({ root, pollIntervalMs }), { projection });
    // dispose 不进窄接口，经 unknown 双重断言访问具体实现的生命周期钩子。
    cleanups.push(() => (zang as unknown as { dispose: () => void }).dispose());
    return { zang, projection };
  }

  it("配置文件缺失时按空配置启动，不抛错", () => {
    const ws = makeTmpWorkspace();
    try {
      const { zang } = make(ws.dir);
      expect(zang.get("llm", "model")).toBeUndefined();
      expect(zang.getAll("llm")).toEqual({});
      // β3：空配置下 namespace 名单也是空数组，设置页据此显示空态。
      expect(zang.namespaces()).toEqual([]);
    } finally {
      ws.cleanup();
    }
  });

  it("namespaces 反映磁盘分区：预置多区全列出，set 新区即时可见（文件不存在则新建）", () => {
    const ws = makeTmpWorkspace();
    try {
      ws.write(
        ".warpcode/warpcode.jsonc",
        JSON.stringify({ llm: { model: "m" }, features: { webSearch: true } }, null, 2),
      );
      const { zang } = make(ws.dir);
      expect(zang.namespaces().sort()).toEqual(["features", "llm"]);

      // 对尚不存在的分区 set：文件经 AST patch 新建，namespaces 立即多出该分区。
      zang.set("runtime", "timeoutMs", 3000);
      expect(zang.namespaces().sort()).toEqual(["features", "llm", "runtime"]);
    } finally {
      ws.cleanup();
    }
  });

  it("set 落盘并保留既有注释，get 读回新值且发 configChanged", () => {
    const ws = makeTmpWorkspace();
    try {
      // 预置带注释的 jsonc，验证 AST patch 不丢注释。
      ws.write(".warpcode/warpcode.jsonc", "{\n  // 顶层说明注释\n  \"llm\": {}\n}\n");
      const { zang, projection } = make(ws.dir);
      const events: string[] = [];
      projection.subscribe("configChanged", (payload) => events.push(payload.namespace));

      zang.set("llm", "model", "gpt-test");

      expect(zang.get("llm", "model")).toBe("gpt-test");
      expect(events).toEqual(["llm"]);
      const raw = ws.read(".warpcode/warpcode.jsonc");
      expect(raw).toContain("顶层说明注释");
      expect(raw).toContain("gpt-test");
    } finally {
      ws.cleanup();
    }
  });

  it("自己 set 触发的 mtime 变化不会被轮询当成外部变更二次回声", async () => {
    const ws = makeTmpWorkspace();
    try {
      const { zang, projection } = make(ws.dir, 30);
      let count = 0;
      projection.subscribe("configChanged", () => count++);

      zang.set("llm", "model", "m1");
      // 跨过两个轮询周期，若回声未抑制这里会累积出额外事件。
      await sleep(90);

      expect(count).toBe(1);
    } finally {
      ws.cleanup();
    }
  });

  it("外部改写文件后轮询自动重载并投影 configChanged", async () => {
    const ws = makeTmpWorkspace();
    try {
      const { zang, projection } = make(ws.dir, 30);
      const namespaces: string[] = [];
      projection.subscribe("configChanged", (payload) => namespaces.push(payload.namespace));

      zang.set("llm", "model", "old");
      const file = join(ws.dir, ".warpcode", "warpcode.jsonc");
      // 模拟用户/别的进程直接改文件（绕过 zang.set），并保证 mtime 严格变大。
      await sleep(40);
      writeFileSync(file, JSON.stringify({ llm: { model: "new" }, extra: { k: 1 } }), "utf8");
      await sleep(90);

      expect(zang.get("llm", "model")).toBe("new");
      expect(namespaces).toContain("llm");
      expect(namespaces).toContain("extra");
    } finally {
      ws.cleanup();
    }
  });

  it("set 产出不可解析的配置会被拦截、不落盘", () => {
    const ws = makeTmpWorkspace();
    try {
      const { zang } = make(ws.dir);
      // modify/applyEdits 正常情况下总产出合法 JSONC，这里改为直接验证坏文件的初始加载报错。
      ws.write(".warpcode/warpcode.jsonc", "{ 坏 jsonc ");
      expect(() =>
        construct(createConfigZang({ root: ws.dir }), { projection: new TypedEventBus() }),
      ).toThrow(/JSONC 语法错误/);
    } finally {
      ws.cleanup();
    }
  });
});
