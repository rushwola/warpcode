import { describe, expect, it } from "vitest";

import {
  BACKOFF_MS,
  CONTENT_MODIFIED,
  isContentModified,
  sleepInterruptible,
  withContentModifiedRetry,
} from "../src/project-index/diagnostics/lsp-retry.js";

/** 构造一个 JSON-RPC 风格的 ContentModified 错误。 */
function contentModifiedError(): Error & { code: number } {
  const err = new Error("ContentModified") as Error & { code: number };
  err.code = CONTENT_MODIFIED;
  return err;
}

describe("isContentModified", () => {
  it("识别带 code -32801 的错误", () => {
    expect(isContentModified(contentModifiedError())).toBe(true);
  });

  it("其他错误码不识别", () => {
    const err = new Error("boom") as Error & { code: number };
    err.code = -32000;
    expect(isContentModified(err)).toBe(false);
    expect(isContentModified(new Error("x"))).toBe(false);
    expect(isContentModified(null)).toBe(false);
    expect(isContentModified({ code: "nope" })).toBe(false);
  });
});

describe("withContentModifiedRetry", () => {
  it("第一次成功直接返回，不重试", async () => {
    let calls = 0;
    const result = await withContentModifiedRetry(async () => {
      calls++;
      return "ok";
    });
    expect(result).toBe("ok");
    expect(calls).toBe(1);
  });

  it("遇到 ContentModified 后退避重试，最终成功", async () => {
    let calls = 0;
    const result = await withContentModifiedRetry(async () => {
      calls++;
      if (calls < 3) throw contentModifiedError();
      return 42;
    });
    expect(result).toBe(42);
    expect(calls).toBe(3);
  });

  it("非 ContentModified 错误不重试，返回 undefined", async () => {
    let calls = 0;
    const result = await withContentModifiedRetry(async () => {
      calls++;
      throw new Error("other failure");
    });
    expect(result).toBeUndefined();
    expect(calls).toBe(1);
  });

  it("重试用尽后返回 undefined", async () => {
    let calls = 0;
    const result = await withContentModifiedRetry(async () => {
      calls++;
      throw contentModifiedError();
    });
    expect(result).toBeUndefined();
    // 首次 + BACKOFF_MS.length 次重试
    expect(calls).toBe(1 + BACKOFF_MS.length);
  });

  it("abort 信号中断退避后返回 undefined", async () => {
    const controller = new AbortController();
    let calls = 0;
    const promise = withContentModifiedRetry(async () => {
      calls++;
      throw contentModifiedError();
    }, controller.signal);
    controller.abort();
    const result = await promise;
    expect(result).toBeUndefined();
    expect(calls).toBeGreaterThanOrEqual(1);
  });
});

describe("sleepInterruptible", () => {
  it("abort 时 reject", async () => {
    const controller = new AbortController();
    const promise = sleepInterruptible(500, controller.signal);
    controller.abort();
    await expect(promise).rejects.toBeDefined();
  });
});
