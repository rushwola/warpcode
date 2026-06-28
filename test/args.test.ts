import { describe, it, expect } from "vitest";
import { parseSessionSubcommand } from "../src/cli/session/parser.js";
import { SESSION_COMMAND } from "../src/cli/session/commands.js";

describe("cli session 子命令解析器", () => {
  describe("新建会话", () => {
    it("无参数返回 new 命令", () => {
      const result = parseSessionSubcommand([]);
      expect(result).toEqual({ type: SESSION_COMMAND.NEW });
    });

    it("支持 --name 参数", () => {
      const result = parseSessionSubcommand(["--name", "测试会话"]);
      expect(result).toEqual({ type: SESSION_COMMAND.NEW, name: "测试会话" });
    });

    it("支持 -n 简写", () => {
      const result = parseSessionSubcommand(["-n", "测试会话"]);
      expect(result).toEqual({ type: SESSION_COMMAND.NEW, name: "测试会话" });
    });
  });

  describe("session 子命令", () => {
    it("loopforge session list", () => {
      const result = parseSessionSubcommand(["session", "list"]);
      expect(result).toEqual({ type: SESSION_COMMAND.LIST });
    });

    it("loopforge session resume", () => {
      const result = parseSessionSubcommand(["session", "resume"]);
      expect(result).toEqual({ type: SESSION_COMMAND.RESUME });
    });

    it("loopforge session resume <id>", () => {
      const result = parseSessionSubcommand([
        "session",
        "resume",
        "session-123",
      ]);
      expect(result).toEqual({
        type: SESSION_COMMAND.RESUME,
        sessionId: "session-123",
      });
    });

    it("loopforge session replay", () => {
      const result = parseSessionSubcommand(["session", "replay"]);
      expect(result).toEqual({ type: SESSION_COMMAND.REPLAY });
    });

    it("loopforge session replay <id>", () => {
      const result = parseSessionSubcommand([
        "session",
        "replay",
        "session-123",
      ]);
      expect(result).toEqual({
        type: SESSION_COMMAND.REPLAY,
        sessionId: "session-123",
      });
    });
  });

  describe("参数顺序", () => {
    it("--name 放在 session list 前", () => {
      const result = parseSessionSubcommand(["--name", "xxx", "session", "list"]);
      // name 被提取，但 list 命令不需要 name，正常解析为 list
      expect(result).toEqual({ type: SESSION_COMMAND.LIST });
    });

    it("未知参数默认为 new", () => {
      const result = parseSessionSubcommand(["unknown"]);
      expect(result).toEqual({ type: SESSION_COMMAND.NEW });
    });
  });
});
