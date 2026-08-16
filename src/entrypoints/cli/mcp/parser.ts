/**
 * `warpcode mcp` 子命令参数解析器。
 *
 * 纯函数：输入剩余参数字符串数组，输出结构化命令对象。形态参考 config/parser.ts。
 * 不做任何 IO / runtime 访问——校验和执行留给 run.ts。
 */
import path from "node:path";

import { MCP_COMMAND, type McpCommandType } from "./commands.js";
import type { McpServerConfig } from "../../../runtime/index.js";

export type McpSubcommand =
  | { type: typeof MCP_COMMAND.LIST; json: boolean; cwd: string }
  | { type: typeof MCP_COMMAND.TOOLS; id?: string; json: boolean; cwd: string }
  | { type: typeof MCP_COMMAND.RESOURCES; id?: string; json: boolean; cwd: string }
  | { type: typeof MCP_COMMAND.ADD; id: string; server: McpServerConfig; global: boolean; cwd: string }
  | { type: typeof MCP_COMMAND.REMOVE; id: string; global: boolean; cwd: string }
  | { type: typeof MCP_COMMAND.ENABLE; id: string; cwd: string }
  | { type: typeof MCP_COMMAND.DISABLE; id: string; cwd: string }
  | { type: typeof MCP_COMMAND.TRUST; id: string; cwd: string }
  | { type: typeof MCP_COMMAND.UNTRUST; id: string; cwd: string }
  | { type: typeof MCP_COMMAND.AUTH; id: string; cwd: string }
  | {
      type: typeof MCP_COMMAND.CALL;
      id: string;
      tool: string;
      input: Record<string, unknown>;
      timeoutMs?: number;
      cwd: string;
    }
  | { type: "unknown"; cwd: string; reason: string; raw: string[] };

/** 供 main.ts 复用：从原始 argv 解析 --cwd（与 config/parser 保持一致）。 */
export function resolveCwd(args: string[]): string {
  const idx = args.indexOf("--cwd");
  const cwd = idx >= 0 ? args[idx + 1] : undefined;
  return cwd ? path.resolve(cwd) : process.cwd();
}

type ParsedFlags = {
  positionals: string[];
  flags: Map<string, string[]>;
  bools: Set<string>;
};

/** 极简 flag 解析：--key value / --key=value / --bool。不依赖外部库。 */
function parseFlags(args: string[]): ParsedFlags {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  const bools = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    if (eq >= 0) {
      const key = body.slice(0, eq);
      const value = body.slice(eq + 1);
      flags.set(key, [...(flags.get(key) ?? []), value]);
      continue;
    }
    // 下一个 token 若不是 flag 则视为该 flag 的值；否则视为布尔开关。
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(body, [...(flags.get(body) ?? []), next]);
      i++;
    } else {
      bools.add(body);
    }
  }
  return { positionals, flags, bools };
}

export function parseMcpSubcommand(args: string[], cwd: string): McpSubcommand {
  const action = args[0] as McpCommandType | undefined;
  const rest = args.slice(1);
  const { positionals, flags, bools } = parseFlags(rest);
  const json = bools.has("json");

  switch (action) {
    case MCP_COMMAND.LIST:
      return { type: MCP_COMMAND.LIST, json, cwd };

    case MCP_COMMAND.TOOLS:
      return { type: MCP_COMMAND.TOOLS, id: positionals[0], json, cwd };

    case MCP_COMMAND.RESOURCES:
      return { type: MCP_COMMAND.RESOURCES, id: positionals[0], json, cwd };

    case MCP_COMMAND.ADD:
      return parseAdd(rest, cwd);

    case MCP_COMMAND.REMOVE: {
      const id = positionals[0];
      if (!id) return { type: "unknown", cwd, reason: "remove requires <id>", raw: args };
      return { type: MCP_COMMAND.REMOVE, id, global: bools.has("global"), cwd };
    }

    case MCP_COMMAND.ENABLE:
    case MCP_COMMAND.DISABLE:
    case MCP_COMMAND.TRUST:
    case MCP_COMMAND.UNTRUST:
    case MCP_COMMAND.AUTH: {
      const id = positionals[0];
      if (!id) return { type: "unknown", cwd, reason: `${action} requires <id>`, raw: args };
      return { type: action, id, cwd };
    }

    case MCP_COMMAND.CALL: {
      const id = positionals[0];
      const tool = positionals[1];
      if (!id || !tool) {
        return { type: "unknown", cwd, reason: "call requires <id> <tool>", raw: args };
      }
      const inputJson = flags.get("input-json")?.[0];
      let input: Record<string, unknown> = {};
      if (inputJson) {
        try {
          const parsed = JSON.parse(inputJson);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return { type: "unknown", cwd, reason: "--input-json must be a JSON object", raw: args };
          }
          input = parsed as Record<string, unknown>;
        } catch (err) {
          return {
            type: "unknown",
            cwd,
            reason: `--input-json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
            raw: args,
          };
        }
      }
      const timeoutStr = flags.get("timeout")?.[0];
      const timeoutMs = timeoutStr ? Number(timeoutStr) : undefined;
      if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
        return { type: "unknown", cwd, reason: "--timeout must be a positive number of ms", raw: args };
      }
      return { type: MCP_COMMAND.CALL, id, tool, input, timeoutMs, cwd };
    }

    default:
      return {
        type: "unknown",
        cwd,
        reason: action ? `unknown mcp action: ${action}` : "no action given",
        raw: args,
      };
  }
}

function parseAdd(rest: string[], cwd: string): McpSubcommand {
  // add <id> [--stdio command args... | --url URL] [--env K=V]... [--header K=V]... [--global]
  // --stdio 是变长的（command + 参数，参数可能以单横线开头如 -y），因此单独手工切分：
  // 收集 --stdio 之后到下一个 --long flag 之前的所有 token。
  const id = rest.find((t) => !t.startsWith("--"));
  if (!id) return { type: "unknown", cwd, reason: "add requires <id>", raw: ["add"] };

  const stdioIdx = rest.indexOf("--stdio");
  const stdioTokens: string[] = [];
  if (stdioIdx >= 0) {
    for (let i = stdioIdx + 1; i < rest.length; i++) {
      if (rest[i]!.startsWith("--")) break;
      stdioTokens.push(rest[i]!);
    }
  }
  // 其余 flag 用通用解析器（去掉 --stdio 及其变长参数，避免它们被误当 positionals）。
  const filtered = rest.filter((t, i) => {
    if (i === stdioIdx) return false;
    if (stdioIdx >= 0 && i > stdioIdx && !t.startsWith("--") && i < nextLongFlagIndex(rest, stdioIdx + 1)) {
      return false;
    }
    return true;
  });
  const { flags, bools } = parseFlags(filtered);

  const url = flags.get("url")?.[0];
  if (stdioTokens.length === 0 && !url) {
    return { type: "unknown", cwd, reason: "add requires --stdio <command...> or --url <http-url>", raw: ["add", id] };
  }
  if (stdioTokens.length > 0 && url) {
    return { type: "unknown", cwd, reason: "add cannot use both --stdio and --url", raw: ["add", id] };
  }
  if (stdioTokens.length > 0 && !stdioTokens[0]) {
    return { type: "unknown", cwd, reason: "--stdio requires a command", raw: ["add", id] };
  }

  const env = parseKeyValueList(flags.get("env"));
  if (env && "error" in env) {
    return { type: "unknown", cwd, reason: env.error, raw: ["add", id] };
  }
  const headers = parseKeyValueList(flags.get("header"));
  if (headers && "error" in headers) {
    return { type: "unknown", cwd, reason: headers.error, raw: ["add", id] };
  }

  const server: McpServerConfig = stdioTokens.length > 0
    ? {
        transport: "stdio",
        command: stdioTokens[0]!,
        args: stdioTokens.slice(1),
        ...(env && !("error" in env) ? { env } : {}),
      }
    : {
        transport: "http",
        url: url!,
        ...(headers && !("error" in headers) && Object.keys(headers).length > 0 ? { headers } : {}),
      };

  return { type: MCP_COMMAND.ADD, id, server, global: bools.has("global"), cwd };
}

/** 返回 fromIndex 之后第一个以 -- 开头的 long flag 的下标；没有则返回数组长度。 */
function nextLongFlagIndex(args: string[], fromIndex: number): number {
  for (let i = fromIndex; i < args.length; i++) {
    if (args[i]!.startsWith("--")) return i;
  }
  return args.length;
}

/** 解析 `--env KEY=VAL --env K2=V2` 成对象；非法形态返回 {error}。 */
function parseKeyValueList(values: string[] | undefined): Record<string, string> | { error: string } | undefined {
  if (!values || values.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const v of values) {
    const eq = v.indexOf("=");
    if (eq <= 0) return { error: `expected KEY=VALUE but got "${v}"` };
    out[v.slice(0, eq)] = v.slice(eq + 1);
  }
  return out;
}
