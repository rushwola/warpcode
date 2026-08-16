import { describe, expect, it } from "vitest";
import {
  buildAcceptResponse,
  normalizeElicitationAnswer,
  normalizeElicitationRequest,
  toMcpElicitationResult,
} from "../src/mcp/elicitation.js";

describe("normalizeElicitationRequest", () => {
  it("把基础类型字段归一成 string/number/boolean/enum", () => {
    const r = normalizeElicitationRequest({
      title: "Create issue",
      message: "Please confirm",
      requestedSchema: {
        title: { type: "string", description: "Issue title" },
        priority: { type: "integer", default: 2 },
        draft: { type: "boolean", default: false },
        assignee: { type: "string", enum: ["alice", "bob"] },
      },
      required: ["title"],
    });
    expect(r.title).toBe("Create issue");
    expect(r.message).toBe("Please confirm");
    const byName = Object.fromEntries(r.fields.map((f) => [f.name, f]));
    expect(byName.title.type).toBe("string");
    expect(byName.title.required).toBe(true);
    expect(byName.priority.type).toBe("number");
    expect(byName.priority.default).toBe(2);
    expect(byName.draft.type).toBe("boolean");
    // 带 enum 的 string 字段升级为 enum。
    expect(byName.assignee.type).toBe("enum");
    expect(byName.assignee.enumValues).toEqual(["alice", "bob"]);
  });

  it("嵌套对象降级为 json 字段", () => {
    const r = normalizeElicitationRequest({
      requestedSchema: {
        meta: { type: "object", properties: { a: { type: "string" } } },
      },
    });
    expect(r.fields[0].type).toBe("json");
  });

  it("非法/缺失 schema 不抛错，返回空 fields 与默认标题", () => {
    expect(normalizeElicitationRequest(null).fields).toEqual([]);
    expect(normalizeElicitationRequest({}).title).toBeTruthy();
  });
});

describe("buildAcceptResponse / toMcpElicitationResult", () => {
  const fields = normalizeElicitationRequest({
    requestedSchema: {
      title: { type: "string" },
      count: { type: "integer" },
      draft: { type: "boolean" },
    },
    required: ["title"],
  }).fields;

  it("按类型 coerce 值；必填缺失抛错", () => {
    expect(() => buildAcceptResponse(fields, {})).toThrow(/required/);
    const out = buildAcceptResponse(fields, { title: "x", count: "3", draft: "true" });
    expect(out.content).toEqual({ title: "x", count: 3, draft: true });
  });

  it("非必填空值被省略", () => {
    const out = buildAcceptResponse(fields, { title: "x", count: "", draft: "" });
    expect(out.content).toEqual({ title: "x" });
  });

  it("toMcpElicitationResult：accept/decline/cancel 三态", () => {
    const values = { title: "x" };
    expect(toMcpElicitationResult(fields, { action: "accept", values }))
      .toEqual({ action: "accept", content: { title: "x" } });
    expect(toMcpElicitationResult(fields, { action: "decline" })).toEqual({ action: "decline" });
    expect(toMcpElicitationResult(fields, { action: "cancel" })).toEqual({ action: "cancel" });
  });

  it("normalizeElicitationAnswer 对非法 response 降级为 cancel", () => {
    expect(normalizeElicitationAnswer(null).action).toBe("cancel");
    expect(normalizeElicitationAnswer({}).action).toBe("cancel");
    expect(normalizeElicitationAnswer({ action: "accept" })).toEqual({ action: "accept", values: {} });
  });
});
