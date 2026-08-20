/**
 * 基于标记文件的项目类型/语言/框架/入口检测。
 *
 * 设计原则：只做"读文件名 + 极轻量解析"，不引入任何第三方清单库，不联网。
 * 检测结果是启发式的（best-effort），overview 文本会如实表达不确定性，不会把猜测说成事实。
 */
import type { ProjectType } from "./types.js";

export type DetectionInput = {
  /** 工作区根目录下的文件/目录名集合（顶层即可，不需要递归）。 */
  topLevelNames: Set<string>;
  /** 可选：package.json 解析后的 JSON（若存在）。 */
  packageJson?: Record<string, unknown> | null;
};

export type DetectionResult = {
  type: ProjectType;
  languages: string[];
  frameworks: string[];
  entrypoints: string[];
};

/** 扩展名 → 语言名的最小映射（只覆盖主流语言，用于规模统计）。 */
const EXT_LANGUAGE: Record<string, string> = {
  ".ts": "TypeScript",
  ".tsx": "TypeScript",
  ".js": "JavaScript",
  ".jsx": "JavaScript",
  ".mjs": "JavaScript",
  ".cjs": "JavaScript",
  ".py": "Python",
  ".go": "Go",
  ".rs": "Rust",
  ".java": "Java",
  ".kt": "Kotlin",
  ".rb": "Ruby",
  ".php": "PHP",
  ".cs": "C#",
  ".cpp": "C++",
  ".cc": "C++",
  ".c": "C",
  ".h": "C/C++",
  ".swift": "Swift",
  ".sh": "Shell",
  ".scala": "Scala",
  ".dart": "Dart",
};

export function detectProject(input: DetectionInput): DetectionResult {
  const { topLevelNames, packageJson } = input;
  const frameworks: string[] = [];
  const entrypoints: string[] = [];

  let type: ProjectType = "unknown";

  // Node / TypeScript
  if (topLevelNames.has("package.json")) {
    type = topLevelNames.has("tsconfig.json") ? "typescript" : "node";
    detectNodeFrameworks(packageJson, frameworks, entrypoints);
  }
  if (topLevelNames.has("tsconfig.json") && type === "unknown") type = "typescript";

  // Python
  if (type === "unknown" && (topLevelNames.has("pyproject.toml") || topLevelNames.has("setup.py") || topLevelNames.has("requirements.txt"))) {
    type = "python";
    if (topLevelNames.has("manage.py")) frameworks.push("django");
    if (topLevelNames.has("app.py") || topLevelNames.has("wsgi.py")) frameworks.push("flask");
    if (topLevelNames.has("main.py")) entrypoints.push("main.py");
  }

  // Go
  if (type === "unknown" && topLevelNames.has("go.mod")) {
    type = "go";
    entrypoints.push("go.mod");
  }

  // Rust
  if (type === "unknown" && topLevelNames.has("Cargo.toml")) {
    type = "rust";
    entrypoints.push("Cargo.toml");
  }

  // Java / Kotlin
  if (type === "unknown" && (topLevelNames.has("pom.xml") || topLevelNames.has("build.gradle") || topLevelNames.has("build.gradle.kts"))) {
    type = "java";
    entrypoints.push(topLevelNames.has("pom.xml") ? "pom.xml" : "build.gradle");
  }

  // .NET
  if (type === "unknown" && (topLevelNames.has(".sln") || topLevelNames.has(".csproj") || topLevelNames.has(".fsproj"))) {
    type = "dotnet";
  }

  // Ruby
  if (type === "unknown" && topLevelNames.has("Gemfile")) {
    type = "ruby";
    if (topLevelNames.has("config.ru")) frameworks.push("rails");
  }

  // PHP
  if (type === "unknown" && (topLevelNames.has("composer.json") || topLevelNames.has("artisan"))) {
    type = "php";
    if (topLevelNames.has("artisan")) frameworks.push("laravel");
  }

  const languages = languagesFromType(type);

  return { type, languages, frameworks: dedupe(frameworks), entrypoints: dedupe(entrypoints) };
}

/** 由文件扩展名统计主要语言（供 overview 的 languages 字段在无标记文件时兜底）。 */
export function languagesFromExtensions(counter: Map<string, number>, limit = 5): string[] {
  const byExt = new Map<string, number>();
  for (const [ext, count] of counter) {
    const lang = EXT_LANGUAGE[ext.toLowerCase()];
    if (lang) byExt.set(lang, (byExt.get(lang) ?? 0) + count);
  }
  return Array.from(byExt.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([lang]) => lang);
}

export function languageForExtension(ext: string): string | undefined {
  return EXT_LANGUAGE[ext.toLowerCase()];
}

function languagesFromType(type: ProjectType): string[] {
  switch (type) {
    case "node":
      return ["JavaScript"];
    case "typescript":
      return ["TypeScript", "JavaScript"];
    case "python":
      return ["Python"];
    case "go":
      return ["Go"];
    case "rust":
      return ["Rust"];
    case "java":
      return ["Java"];
    case "dotnet":
      return ["C#"];
    case "ruby":
      return ["Ruby"];
    case "php":
      return ["PHP"];
    default:
      return [];
  }
}

function detectNodeFrameworks(
  packageJson: Record<string, unknown> | null | undefined,
  frameworks: string[],
  entrypoints: string[],
): void {
  if (!packageJson) return;
  const deps = new Set([
    ...Object.keys((packageJson.dependencies as Record<string, unknown>) ?? {}),
    ...Object.keys((packageJson.devDependencies as Record<string, unknown>) ?? {}),
  ]);

  if (deps.has("next")) frameworks.push("next.js");
  if (deps.has("react")) frameworks.push("react");
  if (deps.has("vue")) frameworks.push("vue");
  if (deps.has("svelte") || deps.has("@sveltejs/kit")) frameworks.push("svelte");
  if (deps.has("express")) frameworks.push("express");
  if (deps.has("fastify")) frameworks.push("fastify");
  if (deps.has("@nestjs/core")) frameworks.push("nestjs");

  const bin = packageJson.bin;
  if (typeof bin === "string") {
    entrypoints.push(bin);
  } else if (bin && typeof bin === "object") {
    for (const v of Object.values(bin as Record<string, unknown>)) {
      if (typeof v === "string") entrypoints.push(v);
    }
  }
  if (typeof packageJson.main === "string") entrypoints.push(packageJson.main);
}

function dedupe(items: string[]): string[] {
  return Array.from(new Set(items));
}
