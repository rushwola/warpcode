import { describe, expect, it } from "vitest";
import { parseMcpSubcommand } from "../src/entrypoints/cli/mcp/parser.js";
import { MCP_COMMAND } from "../src/entrypoints/cli/mcp/commands.js";

const cwd = "/tmp/project";

describe("parseMcpSubcommand", () => {
  it("list --json", () => {
    const cmd = parseMcpSubcommand(["list", "--json"], cwd);
    expect(cmd.type).toBe(MCP_COMMAND.LIST);
    if (cmd.type === MCP_COMMAND.LIST) expect(cmd.json).toBe(true);
  });

  it("add stdio with multi-arg command and -y flag", () => {
    const cmd = parseMcpSubcommand(
      ["add", "fs", "--stdio", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/repo", "--env", "FOO=bar"],
      cwd,
    );
    expect(cmd.type).toBe(MCP_COMMAND.ADD);
    if (cmd.type === MCP_COMMAND.ADD) {
      expect(cmd.server.transport).toBe("stdio");
      if (cmd.server.transport === "stdio") {
        expect(cmd.server.command).toBe("npx");
        expect(cmd.server.args).toEqual(["-y", "@modelcontextprotocol/server-filesystem", "/repo"]);
        expect(cmd.server.env).toEqual({ FOO: "bar" });
      }
    }
  });

  it("add http with url and headers", () => {
    const cmd = parseMcpSubcommand(
      ["add", "linear", "--url", "https://api.linear.app/mcp", "--header", "X-Trace=1", "--global"],
      cwd,
    );
    expect(cmd.type).toBe(MCP_COMMAND.ADD);
    if (cmd.type === MCP_COMMAND.ADD) {
      expect(cmd.global).toBe(true);
      expect(cmd.server.transport).toBe("http");
      if (cmd.server.transport === "http") {
        expect(cmd.server.url).toBe("https://api.linear.app/mcp");
        expect(cmd.server.headers).toEqual({ "X-Trace": "1" });
      }
    }
  });

  it("add without transport is unknown", () => {
    const cmd = parseMcpSubcommand(["add", "x"], cwd);
    expect(cmd.type).toBe("unknown");
  });

  it("call with --input-json object", () => {
    const cmd = parseMcpSubcommand(
      ["call", "fs", "read_file", "--input-json", '{"path":"/a"}', "--timeout", "5000"],
      cwd,
    );
    expect(cmd.type).toBe(MCP_COMMAND.CALL);
    if (cmd.type === MCP_COMMAND.CALL) {
      expect(cmd.id).toBe("fs");
      expect(cmd.tool).toBe("read_file");
      expect(cmd.input).toEqual({ path: "/a" });
      expect(cmd.timeoutMs).toBe(5000);
    }
  });

  it("call with invalid json is unknown", () => {
    const cmd = parseMcpSubcommand(["call", "fs", "t", "--input-json", "{bad"], cwd);
    expect(cmd.type).toBe("unknown");
  });

  it("enable/disable/trust/untrust/auth <id>", () => {
    for (const action of ["enable", "disable", "trust", "untrust", "auth"] as const) {
      const cmd = parseMcpSubcommand([action, "fs"], cwd);
      expect(cmd.type).toBe(action);
      if ("id" in cmd) expect(cmd.id).toBe("fs");
    }
  });

  it("resources [id] and tools [id]", () => {
    const r = parseMcpSubcommand(["resources", "fs"], cwd);
    expect(r.type).toBe(MCP_COMMAND.RESOURCES);
    if (r.type === MCP_COMMAND.RESOURCES) expect(r.id).toBe("fs");
    const t = parseMcpSubcommand(["tools"], cwd);
    expect(t.type).toBe(MCP_COMMAND.TOOLS);
  });
});
