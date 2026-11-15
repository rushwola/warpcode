/**
 * sessions 脏腑：内存消息桶的 append/get/list 与 dispose 清空。
 */
import { describe, expect, it } from "vitest";
import { createSessionsZang } from "../../../src/v2/plugins/core-zang/sessions.js";
import type { LlmMessage } from "../../../src/llm/provider.js";
import { construct } from "../support/kernel-harness.js";

function msg(text: string): LlmMessage {
  return { role: "user", content: [{ type: "text", text }] };
}

function make() {
  return construct(createSessionsZang());
}

describe("v2 sessions 脏腑 内存消息存储", () => {
  it("首次 append 自动建 turn，按写入顺序取回", () => {
    const sessions = make();

    sessions.append("t1", msg("a"));
    sessions.append("t1", msg("b"));
    sessions.append("t2", msg("c"));

    expect(
      sessions.getMessages("t1").map((m) => (m.content[0] as { text: string }).text),
    ).toEqual(["a", "b"]);
    expect(sessions.list()).toEqual(["t1", "t2"]);
  });

  it("未知 turn 返回空数组而非抛错", () => {
    expect(make().getMessages("nope")).toEqual([]);
  });

  it("getMessages 返回拷贝，外部改动不污染内部存储", () => {
    const sessions = make();
    sessions.append("t1", msg("a"));
    const got = sessions.getMessages("t1");
    got.push(msg("injected"));
    expect(sessions.getMessages("t1")).toHaveLength(1);
  });

  it("dispose 后全部 turn 清空", () => {
    const sessions = make();
    sessions.append("t1", msg("a"));
    // dispose 是具体实现的生命周期钩子、刻意不进窄接口，测试经 unknown 双重断言访问。
    (sessions as unknown as { dispose: () => void }).dispose();
    expect(sessions.list()).toEqual([]);
    expect(sessions.getMessages("t1")).toEqual([]);
  });
});
