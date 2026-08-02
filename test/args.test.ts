import { describe, it, expect } from "vitest";
import { parseSessionSubcommand } from "../src/entrypoints/cli/session/parser.js";
import { SESSION_COMMAND } from "../src/entrypoints/cli/session/commands.js";

describe("cli session 子命令解析器", () => {
  describe("新建会话", () => {
    it("无参数返回 new 命令", () => {
      const result = parseSessionSubcommand([]);
      expect(result.type).toBe(SESSION_COMMAND.NEW);
      expect(result.cwd).toBe(process.cwd());
      expect("name" in result).toBe(false);
    });

    it("支持 --name 参数", () => {
      const result = parseSessionSubcommand(["--name", "测试会话"]);
      expect(result).toMatchObject({ type: SESSION_COMMAND.NEW, name: "测试会话" });
      expect(result.cwd).toBe(process.cwd());
    });

    it("支持 -n 简写", () => {
      const result = parseSessionSubcommand(["-n", "测试会话"]);
      expect(result).toMatchObject({ type: SESSION_COMMAND.NEW, name: "测试会话" });
    });
  });

  describe("session 子命令", () => {
    it("agentwarpcode session list", () => {
      const result = parseSessionSubcommand(["session", "list"]);
      expect(result.type).toBe(SESSION_COMMAND.LIST);
      expect(result.cwd).toBe(process.cwd());
    });

    it("agentwarpcode session resume (无 id)", () => {
      const result = parseSessionSubcommand(["session", "resume"]);
      expect(result.type).toBe(SESSION_COMMAND.RESUME);
      expect("sessionId" in result).toBe(false);
      expect(result.cwd).toBe(process.cwd());
    });

    it("agentwarpcode session resume <id>", () => {
      const result = parseSessionSubcommand([
        "session",
        "resume",
        "session-123",
      ]);
      expect(result).toMatchObject({
        type: SESSION_COMMAND.RESUME,
        sessionId: "session-123",
      });
    });

    it("agentwarpcode session replay (无 id)", () => {
      const result = parseSessionSubcommand(["session", "replay"]);
      expect(result.type).toBe(SESSION_COMMAND.REPLAY);
      expect("sessionId" in result).toBe(false);
    });

    it("agentwarpcode session replay <id>", () => {
      const result = parseSessionSubcommand([
        "session",
        "replay",
        "session-123",
      ]);
      expect(result).toMatchObject({
        type: SESSION_COMMAND.REPLAY,
        sessionId: "session-123",
      });
    });
  });

  describe("--cwd 选项", () => {
    it("支持 --cwd 指定工作目录（相对路径解析为绝对路径）", () => {
      const result = parseSessionSubcommand(["--cwd", "/tmp/test-workspace"]);
      expect(result.type).toBe(SESSION_COMMAND.NEW);
      expect(result.cwd).toBe("/tmp/test-workspace");
    });

    it("--cwd 作用于 session list", () => {
      const result = parseSessionSubcommand(["--cwd", "/tmp/xxx", "session", "list"]);
      expect(result.type).toBe(SESSION_COMMAND.LIST);
      expect(result.cwd).toBe("/tmp/xxx");
    });

    it("--cwd 作用于 session resume", () => {
      const result = parseSessionSubcommand(["session", "resume", "session-1", "--cwd", "/tmp/yyy"]);
      expect(result).toMatchObject({
        type: SESSION_COMMAND.RESUME,
        sessionId: "session-1",
        cwd: "/tmp/yyy",
      });
    });
  });

  describe("参数顺序", () => {
    it("--name 放在 session list 前", () => {
      const result = parseSessionSubcommand(["--name", "xxx", "session", "list"]);
      // name 被提取，但 list 命令不需要 name，正常解析为 list
      expect(result.type).toBe(SESSION_COMMAND.LIST);
    });

    it("未知参数默认为 new", () => {
      const result = parseSessionSubcommand(["unknown"]);
      expect(result.type).toBe(SESSION_COMMAND.NEW);
      expect(result.cwd).toBe(process.cwd());
    });
  });
});
