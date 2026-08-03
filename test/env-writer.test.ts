import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { updateDotEnvFile, parseDotEnv } from "../src/utils/env-writer.js";

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "env-writer-test-"));
  return dir;
}

describe("updateDotEnvFile", () => {
  it("空文件时，追加新 key", () => {
    const dir = makeTmpDir();
    const file = join(dir, ".env");

    updateDotEnvFile(file, { WARPCODE_MODEL: "gpt-4", WARPCODE_API_KEY: "sk-123" });

    const content = readFileSync(file, "utf8");
    expect(content).toContain("WARPCODE_MODEL=gpt-4");
    expect(content).toContain("WARPCODE_API_KEY=sk-123");
  });

  it("更新已有 key，保留其他 key 和注释", () => {
    const dir = makeTmpDir();
    const file = join(dir, ".env");
    writeFileSync(file, `# 这是配置文件
WARPCODE_MODEL=old-model
WARPCODE_CONTEXT_WINDOW=128000
# 下面是搜索配置
WARPCODE_WEB_SEARCH_PROVIDER=tavily
CUSTOM_VAR=hello
`);

    updateDotEnvFile(file, { WARPCODE_MODEL: "new-model" });

    const content = readFileSync(file, "utf8");
    expect(content).toContain("WARPCODE_MODEL=new-model");
    expect(content).toContain("WARPCODE_CONTEXT_WINDOW=128000");
    expect(content).toContain("WARPCODE_WEB_SEARCH_PROVIDER=tavily");
    expect(content).toContain("CUSTOM_VAR=hello");
    expect(content).toContain("# 这是配置文件");
    expect(content).toContain("# 下面是搜索配置");
    // 确认旧值被改掉了
    expect(content).not.toContain("WARPCODE_MODEL=old-model");
  });

  it("删除 value 为空的 key", () => {
    const dir = makeTmpDir();
    const file = join(dir, ".env");
    writeFileSync(file, `WARPCODE_MODEL=gpt-4
WARPCODE_API_KEY=sk-123
OTHER=value
`);

    updateDotEnvFile(file, { WARPCODE_API_KEY: "" });

    const content = readFileSync(file, "utf8");
    expect(content).toContain("WARPCODE_MODEL=gpt-4");
    expect(content).not.toContain("WARPCODE_API_KEY");
    expect(content).toContain("OTHER=value");
  });

  it("value 为 null 时删除 key", () => {
    const dir = makeTmpDir();
    const file = join(dir, ".env");
    writeFileSync(file, `A=1\nB=2\n`);

    updateDotEnvFile(file, { A: null });

    const content = readFileSync(file, "utf8");
    expect(content).not.toContain("A=1");
    expect(content).toContain("B=2");
  });

  it("保留带引号的值", () => {
    const dir = makeTmpDir();
    const file = join(dir, ".env");
    writeFileSync(file, `DB_HOST="localhost"
DB_USER='admin'
`);

    updateDotEnvFile(file, { DB_HOST: "remotehost" });

    const content = readFileSync(file, "utf8");
    expect(content).toContain('DB_HOST="remotehost"');
    expect(content).toContain("DB_USER='admin'");
  });

  it("value 含空格时自动加双引号", () => {
    const dir = makeTmpDir();
    const file = join(dir, ".env");

    updateDotEnvFile(file, { GREETING: "hello world" });

    const content = readFileSync(file, "utf8");
    expect(content).toContain('GREETING="hello world"');
  });

  it("保留 export 前缀", () => {
    const dir = makeTmpDir();
    const file = join(dir, ".env");
    writeFileSync(file, `export PATH=/usr/bin
export EDITOR=vim
`);

    updateDotEnvFile(file, { EDITOR: "emacs" });

    const content = readFileSync(file, "utf8");
    expect(content).toContain("export PATH=/usr/bin");
    expect(content).toContain("export EDITOR=emacs");
  });

  it("保留空行和文件末尾换行", () => {
    const dir = makeTmpDir();
    const file = join(dir, ".env");
    writeFileSync(file, "A=1\n\nB=2\n");

    updateDotEnvFile(file, { A: "new" });

    const content = readFileSync(file, "utf8");
    expect(content).toBe("A=new\n\nB=2\n");
  });

  it("文件不存在时自动创建", () => {
    const dir = makeTmpDir();
    const subdir = join(dir, "nested", "dir");
    const file = join(subdir, ".env");

    updateDotEnvFile(file, { FOO: "bar" });

    const content = readFileSync(file, "utf8");
    expect(content).toContain("FOO=bar");
  });

  it("updates 为空时不修改文件", () => {
    const dir = makeTmpDir();
    const file = join(dir, ".env");
    const original = "A=1\nB=2\n";
    writeFileSync(file, original);

    updateDotEnvFile(file, {});

    const content = readFileSync(file, "utf8");
    expect(content).toBe(original);
  });

  it("重复 key 全部更新", () => {
    const dir = makeTmpDir();
    const file = join(dir, ".env");
    writeFileSync(file, "A=1\nA=2\nB=3\n");

    updateDotEnvFile(file, { A: "new" });

    const content = readFileSync(file, "utf8");
    expect(content.match(/A=new/g)?.length).toBe(2);
    expect(content).toContain("B=3");
  });

  it("忽略 undefined 值", () => {
    const dir = makeTmpDir();
    const file = join(dir, ".env");
    writeFileSync(file, "A=1\nB=2\n");

    updateDotEnvFile(file, { A: undefined, B: "new" });

    const content = readFileSync(file, "utf8");
    expect(content).toContain("A=1");
    expect(content).toContain("B=new");
  });
});

describe("parseDotEnv", () => {
  it("解析基本的 KEY=VALUE", () => {
    const result = parseDotEnv("A=1\nB=hello\n");
    expect(result).toEqual({ A: "1", B: "hello" });
  });

  it("解析带引号的值", () => {
    const result = parseDotEnv('A="hello world"\nB=\'foo bar\'\n');
    expect(result.A).toBe("hello world");
    expect(result.B).toBe("foo bar");
  });

  it("跳过注释和空行", () => {
    const result = parseDotEnv("# comment\nA=1\n\n// another\nB=2\n");
    expect(result).toEqual({ A: "1", B: "2" });
  });

  it("支持 export 前缀", () => {
    const result = parseDotEnv("export FOO=bar\n");
    expect(result.FOO).toBe("bar");
  });
});
