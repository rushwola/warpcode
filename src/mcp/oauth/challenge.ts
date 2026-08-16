/**
 * WWW-Authenticate challenge 解析（RFC 7235 / RFC 6750 / RFC 9728）。
 *
 * 未携带令牌的请求打到受 OAuth 保护的 MCP endpoint 时，server 通常回：
 *
 *   WWW-Authenticate: Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource"
 *
 * 这个 challenge 是 server"隐式声明"自己支持 OAuth 的关键信号——标准远程 MCP server
 * （Linear/Notion/GitHub 等）一般不需要用户在配置里写 oauth 段。registry 据此判断
 * 一个没有 config.oauth 的 401 是否应当拉起 PKCE 浏览器授权（spec §9.2.1）。
 *
 * 授权服务器本身仍由 RFC 8414 .well-known/oauth-authorization-server 自动发现
 * （metadata.ts），不在这里消费 resource_metadata（那是 RFC 9728 受保护资源元数据，
 * 需要额外一跳，v1.0 不做）。
 */

/** 单个解析后的 challenge：认证方案 + 键值参数。 */
export type AuthChallenge = {
  /** 认证方案，小写（如 "bearer"、"basic"）。 */
  scheme: string;
  /** 解析出的参数（key 小写，value 已去引号）。 */
  params: Record<string, string>;
};

/**
 * 解析 WWW-Authenticate 头值为一个或多个 challenge。
 *
 * 一个响应可能同时提供多个 challenge（如 `Bearer ..., Basic ...`），它们由逗号分隔，
 * 而 challenge 内部的 auth-params 也用逗号分隔——不能用 split(",") 粗切。这里用一个
 * 轻量 tokenizer：逐字符扫描，引号内逗号不算分隔，遇到"裸 token 后不接 ="才视为新
 * challenge 的起点。
 */
export function parseWwwAuthenticate(header: string): AuthChallenge[] {
  const challenges: AuthChallenge[] = [];
  // 先把整个头按"challenge 边界"切成 token 列表。
  const parts = splitChallenges(header);

  for (const part of parts) {
    const parsed = parseOneChallenge(part);
    if (parsed) challenges.push(parsed);
  }
  return challenges;
}

/** 判断一个 WWW-Authenticate 头是否声明了 Bearer（OAuth）能力。 */
export function hasBearerChallenge(header: string | undefined): boolean {
  if (!header) return false;
  return parseWwwAuthenticate(header).some((c) => c.scheme === "bearer");
}

/** 把单个 challenge 段（"Bearer k=v, k2=v2"）解析成方案 + 参数。 */
function parseOneChallenge(raw: string): AuthChallenge | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 第一个空白分隔 scheme 与参数；无参数时整段就是 scheme。
  const spaceIdx = indexOfWhitespace(trimmed);
  const scheme = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
  const paramStr = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1);
  if (!scheme) return null;

  const params: Record<string, string> = {};
  for (const pair of splitAuthParams(paramStr)) {
    const eq = pair.indexOf("=");
    if (eq === -1) continue; // 裸 token（如 scheme 重复）忽略
    const key = pair.slice(0, eq).trim().toLowerCase();
    const value = unquote(pair.slice(eq + 1).trim());
    if (key) params[key] = value;
  }
  return { scheme, params };
}

/** 按 challenge 边界切分（引号内逗号不算）。 */
function splitChallenges(header: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === "," && !inQuotes) {
      // 这个逗号到底是当前 challenge 的参数分隔，还是下一个 challenge 的起点？
      // 看下一个非空白 token：若它形如 key=... 则仍是参数，否则是新 scheme。
      const rest = header.slice(i + 1);
      if (startsWithNewChallenge(rest)) {
        result.push(current);
        current = "";
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) result.push(current);
  return result;
}

/** 判断逗号后的剩余文本是否开启一个新 challenge（"Scheme ..."，而不是 "key=..."）。 */
function startsWithNewChallenge(restAfterComma: string): boolean {
  const match = /^\s*([!#$%&'*+\-.^_`|~0-9A-Za-z]+)/.exec(restAfterComma);
  if (!match) return false;
  // 取 scheme token 后第一个非空字符：如果是 "="，那它是个 key=value 参数。
  let i = match[0].length;
  while (i < restAfterComma.length && /\s/.test(restAfterComma[i])) i++;
  return restAfterComma[i] !== "=";
}

/** 把 auth-param 列表按逗号切分（引号内逗号不算）。 */
function splitAuthParams(paramStr: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (const ch of paramStr) {
    if (ch === '"') inQuotes = !inQuotes;
    if (ch === "," && !inQuotes) {
      if (current.trim()) result.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) result.push(current);
  return result;
}

function indexOfWhitespace(s: string): number {
  for (let i = 0; i < s.length; i++) {
    if (/\s/.test(s[i])) return i;
  }
  return -1;
}

/** 去掉被引号包裹的值的外层引号，并处理反斜杠转义。 */
function unquote(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return value;
}
