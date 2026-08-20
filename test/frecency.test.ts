import { describe, expect, it } from "vitest";

import { computeFrecency, FrecencyStore } from "../src/project-index/frecency.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_000_000_000_000;

describe("computeFrecency", () => {
  it("returns 0 for no accesses", () => {
    expect(computeFrecency([], NOW)).toBe(0);
  });

  it("is higher for a recent access than an old one", () => {
    const recent = computeFrecency([{ at: NOW - 1000, w: 1 }], NOW);
    const old = computeFrecency([{ at: NOW - 30 * DAY, w: 1 }], NOW);
    expect(recent).toBeGreaterThan(old);
  });

  it("decays by roughly half after the half-life", () => {
    const fresh = computeFrecency([{ at: NOW, w: 1 }], NOW);
    const halved = computeFrecency([{ at: NOW - 3 * DAY, w: 1 }], NOW);
    // tanh(1) ≈ 0.7616, tanh(0.5) ≈ 0.4621；比值约 0.6，不强求精确，只断言明显衰减。
    expect(halved).toBeLessThan(fresh * 0.75);
  });

  it("saturates with many accesses (diminishing returns) and stays within [0,1]", () => {
    const few = computeFrecency([{ at: NOW, w: 1 }], NOW);
    const many = Array.from({ length: 100 }, () => ({ at: NOW, w: 1 }));
    const value = computeFrecency(many, NOW);
    // tanh 把结果压在 [0,1]；100 次访问接近饱和（=1），且明显高于单次访问。
    expect(value).toBeLessThanOrEqual(1);
    expect(value).toBeGreaterThan(few);
  });
});

describe("FrecencyStore", () => {
  it("tracks and retrieves weight", () => {
    const store = new FrecencyStore();
    store.touch("a.ts", 1, NOW);
    expect(store.weight("a.ts", NOW)).toBeGreaterThan(0);
    expect(store.weight("b.ts", NOW)).toBe(0);
  });

  it("retain keeps only paths still present", () => {
    const store = new FrecencyStore();
    store.touch("keep.ts", 1, NOW);
    store.touch("gone.ts", 1, NOW);
    const next = store.retain(new Set(["keep.ts"]));
    expect(next.weight("keep.ts", NOW)).toBeGreaterThan(0);
    expect(next.weight("gone.ts", NOW)).toBe(0);
  });

  it("ignores non-positive weights", () => {
    const store = new FrecencyStore();
    store.touch("a.ts", 0, NOW);
    expect(store.weight("a.ts", NOW)).toBe(0);
  });
});
