/**
 * 文件扩展名 → LSP languageId 映射。
 *
 * textDocument/didOpen 必须带 languageId，多数 server 据此选择语言服务。这里维护
 * 一份覆盖常见语言的静态表；查不到时回退到去掉点号的扩展名（多数 server 也接受）。
 * 参照各语言 server 文档与 VS Code 内置 language id 约定，保持纯数据、无副作用。
 */

const EXTENSION_TO_LANGUAGE: Record<string, string> = {
  // Web / JS 家族
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascriptreact",
  ".ts": "typescript",
  ".tsx": "typescriptreact",
  ".mts": "typescript",
  ".cts": "typescript",
  ".vue": "vue",
  ".svelte": "svelte",
  ".astro": "astro",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".scss": "scss",
  ".sass": "sass",
  ".less": "less",
  ".json": "json",
  ".jsonc": "jsonc",
  ".json5": "json5",
  ".map": "json",
  ".webmanifest": "json",
  // 配置 / 数据
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".ini": "ini",
  ".xml": "xml",
  ".csv": "csv",
  ".properties": "properties",
  ".env": "dotenv",
  // 文档 / 标记
  ".md": "markdown",
  ".mdx": "mdx",
  ".tex": "latex",
  // 后端 / 系统语言
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".scala": "scala",
  ".rb": "ruby",
  ".php": "php",
  ".cs": "csharp",
  ".fs": "fsharp",
  ".clj": "clojure",
  ".cljs": "clojurescript",
  ".groovy": "groovy",
  ".dart": "dart",
  ".swift": "swift",
  ".m": "objective-c",
  ".mm": "objective-cpp",
  // C / C++
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hh": "cpp",
  ".hpp": "cpp",
  ".hxx": "cpp",
  // 脚本 / shell
  ".sh": "shellscript",
  ".bash": "shellscript",
  ".zsh": "shellscript",
  ".fish": "fish",
  ".ps1": "powershell",
  ".psm1": "powershell",
  ".bat": "bat",
  ".cmd": "bat",
  ".lua": "lua",
  ".pl": "perl",
  ".pm": "perl",
  ".r": "r",
  ".R": "r",
  ".jl": "julia",
  ".ex": "elixir",
  ".exs": "elixir",
  ".erl": "erlang",
  ".hrl": "erlang",
  ".zig": "zig",
  ".v": "v",
  ".nim": "nim",
  // 函数式 / ML
  ".ml": "ocaml",
  ".mli": "ocaml",
  ".hs": "haskell",
  ".lhs": "haskell",
  ".elm": "elm",
  // 前端模板 / 样式补充
  ".pug": "jade",
  ".haml": "haml",
  ".slim": "slim",
  // 基础设施
  ".tf": "terraform",
  ".tfvars": "terraform",
  ".hcl": "hcl",
  ".dockerfile": "dockerfile",
  ".prisma": "prisma",
  ".sql": "sql",
  ".graphql": "graphql",
  ".gql": "graphql",
  ".proto": "proto3",
  ".nginx": "nginx",
  // .NET / 其它
  ".vb": "vb",
};

/** 无扩展名但文件名本身决定 languageId 的特例（Dockerfile / Makefile 等）。 */
const FILENAME_TO_LANGUAGE: Record<string, string> = {
  Dockerfile: "dockerfile",
  Makefile: "makefile",
  GNUmakefile: "makefile",
  Rakefile: "ruby",
  Gemfile: "ruby",
  Podfile: "ruby",
  FASTFILE: "ruby",
  ".bashrc": "shellscript",
  ".zshrc": "shellscript",
  ".profile": "shellscript",
};

/**
 * 按路径推断 LSP languageId。
 *
 * 先匹配完整文件名（Dockerfile 等无扩展名特例），再按扩展名查表；都查不到时回退到
 * 去掉点号的扩展名（很多 server 接受 "ts"/"py" 这类形式），再不行返回 "plaintext"。
 */
export function languageIdForPath(filePath: string): string {
  const basename = filePath.split(/[\\/]/).pop() ?? "";
  if (FILENAME_TO_LANGUAGE[basename]) return FILENAME_TO_LANGUAGE[basename];

  const dot = basename.lastIndexOf(".");
  if (dot < 0) return "plaintext";
  const ext = basename.slice(dot).toLowerCase();
  return EXTENSION_TO_LANGUAGE[ext] ?? ext.slice(1);
}
