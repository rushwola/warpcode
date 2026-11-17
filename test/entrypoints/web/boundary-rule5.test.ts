/**
 * 边界规则五（web 入口）纯函数测试。
 *
 * check-boundaries.mjs 把规则评估抽成 evaluateTarget 纯函数，这里用虚拟路径
 * 直接驱动，不必落盘起子进程。同时回归规则三的顺序敏感点：web 目录必须先被
 * 排除出"v1 不得引 v2"，否则规则五永远没有执行机会。
 */
import { describe, expect, it } from "vitest";
import { evaluateTarget } from "../../../scripts/check-boundaries.mjs";

const SERVER_FILE = "entrypoints/web/server/ws-hub.ts";
const CLIENT_FILE = "entrypoints/web/client/src/lib/store.ts";

describe("v2 边界规则五 a：web server 半", () => {
  it("放行 v2/runtime barrel 与 server 包内同级模块", () => {
    expect(
      evaluateTarget({ relFile: SERVER_FILE, target: "v2/runtime/index.js" }),
    ).toBeNull();
    expect(
      evaluateTarget({ relFile: SERVER_FILE, target: "entrypoints/web/server/static.js" }),
    ).toBeNull();
  });

  it("拒绝直连 v2/contract、v2/kernel 等 runtime barrel 之外的 v2 内部目录", () => {
    expect(
      evaluateTarget({ relFile: SERVER_FILE, target: "v2/contract/events.js" }),
    ).toMatch(/web server 半/);
    expect(
      evaluateTarget({ relFile: SERVER_FILE, target: "v2/kernel/index.js" }),
    ).toMatch(/web server 半/);
  });

  it("拒绝引用 v1 模块（ws 是裸包导入，根本不进相对路径评估，不在此列）", () => {
    expect(
      evaluateTarget({ relFile: SERVER_FILE, target: "llm/provider.js" }),
    ).toMatch(/web server 半/);
  });
});

describe("v2 边界规则五 b：web client 半", () => {
  it("放行 client 包内互引（含 CSS 副作用导入解析到 client 内的形态）", () => {
    expect(
      evaluateTarget({
        relFile: CLIENT_FILE,
        target: "entrypoints/web/client/src/components/Chat.tsx",
      }),
    ).toBeNull();
  });

  it("放行顶层 import type 引用 v2/contract 类型", () => {
    expect(
      evaluateTarget({
        relFile: CLIENT_FILE,
        target: "v2/contract/events.js",
        statement: 'import type { ProjectionEvents } from "../../../v2/contract/events.js";',
      }),
    ).toBeNull();
  });

  it("拒绝花括号内联 type 修饰：必须是顶层 import type", () => {
    expect(
      evaluateTarget({
        relFile: CLIENT_FILE,
        target: "v2/contract/events.js",
        statement: 'import { type ProjectionEvents } from "../../../v2/contract/events.js";',
      }),
    ).toMatch(/顶层 import type/);
  });

  it("拒绝运行时 import 引用 v2/contract（编译期擦除纪律的兜底）", () => {
    expect(
      evaluateTarget({
        relFile: CLIENT_FILE,
        target: "v2/contract/events.js",
        statement: 'import { PROJECTION_EVENT_NAMES } from "../../../v2/contract/events.js";',
      }),
    ).toMatch(/顶层 import type/);
  });

  it("拒绝 v2/runtime、v2/kernel 与任何 v1 模块", () => {
    expect(
      evaluateTarget({
        relFile: CLIENT_FILE,
        target: "v2/runtime/index.js",
        statement: 'import { createV2Runtime } from "../../../v2/runtime/index.js";',
      }),
    ).toMatch(/越界模块/);
    expect(
      evaluateTarget({
        relFile: CLIENT_FILE,
        target: "v2/kernel/index.js",
        statement: 'import type { Kernel } from "../../../v2/kernel/index.js";',
      }),
    ).toMatch(/越界模块/);
    expect(
      evaluateTarget({
        relFile: CLIENT_FILE,
        target: "llm/provider.js",
        statement: 'import type { LlmMessage } from "../../../llm/provider.js";',
      }),
    ).toMatch(/越界模块/);
  });
});

describe("v2 边界顺序回归：web 不被规则三误判为 v1 代码", () => {
  it("server/client 引用 v2 时不返回规则三的'v1 代码不得 import v2'消息", () => {
    const serverMessage = evaluateTarget({
      relFile: SERVER_FILE,
      target: "v2/runtime/index.js",
    });
    expect(serverMessage).toBeNull();

    // client 的违规消息必须来自规则五 b，而不是规则三——用消息文案钉死分派归属。
    const clientMessage = evaluateTarget({
      relFile: CLIENT_FILE,
      target: "v2/runtime/index.js",
      statement: 'import { x } from "../../../v2/runtime/index.js";',
    });
    expect(clientMessage).toMatch(/web client 半/);
    expect(clientMessage).not.toMatch(/v1 代码不得/);
  });
});
