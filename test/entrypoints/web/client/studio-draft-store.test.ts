/**
 * StudioDraftStore 草稿态测试（node 环境，零 DOM 零 IO）。
 * spec §8.2：本地草稿与服务端投影分层——这里钉死草稿语义本身：
 * 脏标记派生、冲突登记/裁决、tab 生命周期与订阅纪律。
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  closePlugin,
  closeTab,
  editDoc,
  getActiveDoc,
  getDoc,
  getStudioState,
  markSaved,
  openDoc,
  openNewDoc,
  refreshDoc,
  resetStudioForTests,
  resolveConflict,
  setActiveTab,
  studioDocKey,
  subscribeStudio,
} from "../../../../src/entrypoints/web/client/src/lib/studio-draft-store.js";

afterEach(() => {
  resetStudioForTests();
});

describe("β3 studio 草稿 store：打开与 tab 生命周期", () => {
  it("openDoc 注册干净文档并激活，复合键保留 path 内的目录分隔符", () => {
    const key = studioDocKey("demo", "client/index.tsx");
    expect(key).toBe("demo/client/index.tsx");
    openDoc("demo", "client/index.tsx", "export default 1;", 100);

    const state = getStudioState();
    expect(state.activeKey).toBe(key);
    expect(state.openTabs).toEqual([{ key, plugin: "demo", path: "client/index.tsx" }]);
    expect(state.docs[key]).toMatchObject({
      content: "export default 1;",
      savedContent: "export default 1;",
      savedMtime: 100,
      dirty: false,
      conflict: null,
    });
  });

  it("重复 openDoc 只激活不覆盖：脏草稿在切回时原样保留", () => {
    const first = studioDocKey("demo", "a.ts");
    openDoc("demo", "a.ts", "原文字", 100);
    openDoc("demo", "b.ts", "b", 101);
    editDoc(first, "未保存的修改");
    // 磁盘上 a.ts 已被外部改写，但 openDoc 不许隐式覆盖草稿。
    const returned = openDoc("demo", "a.ts", "磁盘新文字", 200);

    expect(returned.activeKey).toBe(first);
    expect(getDoc(first)?.content).toBe("未保存的修改");
    expect(getDoc(first)?.savedMtime).toBe(100);
    expect(getStudioState().openTabs).toHaveLength(2);
  });

  it("openNewDoc 落为 savedMtime undefined 的脏空文档，重复调用只激活", () => {
    openNewDoc("demo", "new.ts");
    const key = studioDocKey("demo", "new.ts");
    expect(getDoc(key)).toMatchObject({ content: "", savedMtime: undefined, dirty: true });

    editDoc(key, "草稿");
    const returned = openNewDoc("demo", "new.ts");
    expect(returned.activeKey).toBe(key);
    expect(getDoc(key)?.content).toBe("草稿");
  });

  it("setActiveTab 拒绝未知键，切到本就激活的 tab 返回同引用", () => {
    openDoc("demo", "a.ts", "a", 1);
    const before = getStudioState();
    expect(setActiveTab("not-exist")).toBe(before);
    expect(setActiveTab(before.activeKey ?? "")).toBe(before);
  });

  it("closeTab 移除 tab 与草稿；关激活 tab 时激活位让给前一个", () => {
    const a = studioDocKey("demo", "a.ts");
    const b = studioDocKey("demo", "b.ts");
    const c = studioDocKey("demo", "c.ts");
    openDoc("demo", "a.ts", "a", 1);
    openDoc("demo", "b.ts", "b", 2);
    openDoc("demo", "c.ts", "c", 3);

    closeTab(b);
    expect(getStudioState().openTabs.map((tab) => tab.key)).toEqual([a, c]);
    expect(getDoc(b)).toBeUndefined();
    // 关的是非激活 tab（当前激活 c），激活位不变。
    expect(getStudioState().activeKey).toBe(c);

    closeTab(c);
    // c 是第一个之外的最后一个，让位给前一个 a。
    expect(getStudioState().activeKey).toBe(a);

    closeTab(a);
    const empty = getStudioState();
    expect(empty.openTabs).toEqual([]);
    expect(empty.activeKey).toBeNull();
    expect(empty.docs).toEqual({});
  });

  it("closePlugin 级联清掉该插件全部 tab，其他插件不受影响", () => {
    const k1 = studioDocKey("demo", "a.ts");
    const k2 = studioDocKey("demo", "b.ts");
    const other = studioDocKey("other", "a.ts");
    openDoc("demo", "a.ts", "a", 1);
    openDoc("demo", "b.ts", "b", 2);
    openDoc("other", "a.ts", "a", 3);

    closePlugin("demo");
    const state = getStudioState();
    expect(state.openTabs.map((tab) => tab.key)).toEqual([other]);
    expect(state.docs[k1]).toBeUndefined();
    expect(state.docs[k2]).toBeUndefined();
    expect(state.docs[other]).toBeDefined();
    // 激活位被带走时重新落到幸存 tab。
    expect(state.activeKey).toBe(other);

    // 没有该插件的 tab 时是 no-op，快照同引用。
    expect(closePlugin("demo")).toBe(state);
  });
});

describe("β3 studio 草稿 store：编辑、保存对账", () => {
  it("editDoc 的脏标记由与基线比对派生，改回原文自动清脏", () => {
    const key = studioDocKey("demo", "a.ts");
    openDoc("demo", "a.ts", "原文", 100);

    editDoc(key, "改过");
    expect(getDoc(key)).toMatchObject({ content: "改过", dirty: true });

    editDoc(key, "原文");
    expect(getDoc(key)?.dirty).toBe(false);
    expect(getDoc(key)?.savedContent).toBe("原文");
  });

  it("相同文字编辑是 no-op，返回同引用且不通知订阅者", () => {
    const key = studioDocKey("demo", "a.ts");
    openDoc("demo", "a.ts", "原文", 100);
    const before = getStudioState();
    const events: number[] = [];
    const unsubscribe = subscribeStudio(() => events.push(1));

    expect(editDoc(key, "原文")).toBe(before);
    expect(events).toEqual([]);
    unsubscribe();
  });

  it("markSaved 把当前文字提升为基线并清脏，但不编造 mtime", () => {
    const key = studioDocKey("demo", "a.ts");
    openDoc("demo", "a.ts", "原文", 100);
    editDoc(key, "新文字");
    markSaved(key);

    const doc = getDoc(key);
    expect(doc?.savedContent).toBe("新文字");
    expect(doc?.dirty).toBe(false);
    // PUT 回程不带 mtime：保留旧基线值，等下次刷新自然对账。
    expect(doc?.savedMtime).toBe(100);
  });

  it("getActiveDoc 跟随激活 tab，全关后返回 undefined", () => {
    openDoc("demo", "a.ts", "a", 1);
    expect(getActiveDoc()?.path).toBe("a.ts");
    closeTab(studioDocKey("demo", "a.ts"));
    expect(getActiveDoc()).toBeUndefined();
  });
});

describe("β3 studio 草稿 store：外部变更冲突", () => {
  it("干净文档刷新时静默采用磁盘新版本", () => {
    const key = studioDocKey("demo", "a.ts");
    openDoc("demo", "a.ts", "旧", 100);
    refreshDoc(key, "磁盘新内容", 200);

    const doc = getDoc(key);
    expect(doc?.content).toBe("磁盘新内容");
    expect(doc?.savedContent).toBe("磁盘新内容");
    expect(doc?.savedMtime).toBe(200);
    expect(doc?.conflict).toBeNull();
  });

  it("脏文档遇 mtime 变化登记冲突，草稿与磁盘版本都保留", () => {
    const key = studioDocKey("demo", "a.ts");
    openDoc("demo", "a.ts", "基线", 100);
    editDoc(key, "我的未保存修改");
    refreshDoc(key, "终端改的内容", 200);

    const doc = getDoc(key);
    expect(doc?.content).toBe("我的未保存修改");
    expect(doc?.dirty).toBe(true);
    expect(doc?.conflict).toEqual({ remoteContent: "终端改的内容", remoteMtime: 200 });
  });

  it("脏文档但 mtime 未变不产生冲突；已冲突后重复刷新不覆盖裁决窗口", () => {
    const key = studioDocKey("demo", "a.ts");
    openDoc("demo", "a.ts", "基线", 100);
    editDoc(key, "修改");

    const sameMtime = refreshDoc(key, "内容恰好一样", 100);
    expect(sameMtime.docs[key].conflict).toBeNull();

    refreshDoc(key, "终端改的", 200);
    // 冲突登记后再来一版磁盘内容，不覆盖用户正在裁决的那一版。
    const state = refreshDoc(key, "终端又改了", 300);
    expect(state.docs[key].conflict).toEqual({ remoteContent: "终端改的", remoteMtime: 200 });
  });

  it("新建未落盘文档刷新无意义，原样返回", () => {
    openNewDoc("demo", "brand-new.ts");
    const key = studioDocKey("demo", "brand-new.ts");
    const before = getStudioState();
    expect(refreshDoc(key, "随便", 999)).toBe(before);
  });

  it("resolveConflict discard：回滚到磁盘版本并恢复干净态", () => {
    const key = studioDocKey("demo", "a.ts");
    openDoc("demo", "a.ts", "基线", 100);
    editDoc(key, "本地草稿");
    refreshDoc(key, "磁盘版", 200);

    resolveConflict(key, "discard");
    const doc = getDoc(key);
    expect(doc?.content).toBe("磁盘版");
    expect(doc?.savedContent).toBe("磁盘版");
    expect(doc?.savedMtime).toBe(200);
    expect(doc?.dirty).toBe(false);
    expect(doc?.conflict).toBeNull();
  });

  it("resolveConflict overwrite：保留本地脏草稿仅清冲突，保存前再变仍可被发现", () => {
    const key = studioDocKey("demo", "a.ts");
    openDoc("demo", "a.ts", "基线", 100);
    editDoc(key, "本地草稿");
    refreshDoc(key, "磁盘版", 200);

    resolveConflict(key, "overwrite");
    const doc = getDoc(key);
    expect(doc?.content).toBe("本地草稿");
    expect(doc?.dirty).toBe(true);
    expect(doc?.conflict).toBeNull();
    // 旧基线保留：markSaved 前若磁盘再动，refresh 仍按 mtime 差异再次报警。
    expect(doc?.savedMtime).toBe(100);

    refreshDoc(key, "磁盘第三版", 300);
    expect(getDoc(key)?.conflict).toEqual({ remoteContent: "磁盘第三版", remoteMtime: 300 });
  });

  it("无冲突时裁决是 no-op，未知键不抛错", () => {
    const key = studioDocKey("demo", "a.ts");
    openDoc("demo", "a.ts", "x", 1);
    const before = getStudioState();
    expect(resolveConflict(key, "discard")).toBe(before);
    expect(resolveConflict("nope/key", "overwrite")).toBe(before);
  });
});

describe("β3 studio 草稿 store：订阅与重置", () => {
  it("变更同步通知订阅者，退订后不再收到；reset 模拟刷新丢草稿", () => {
    const events: string[] = [];
    const unsubscribe = subscribeStudio(() => events.push(getStudioState().activeKey ?? "null"));

    openDoc("demo", "a.ts", "a", 1);
    openDoc("demo", "b.ts", "b", 2);
    expect(events).toEqual([studioDocKey("demo", "a.ts"), studioDocKey("demo", "b.ts")]);

    unsubscribe();
    editDoc(studioDocKey("demo", "a.ts"), "静音修改");
    expect(events).toHaveLength(2);

    resetStudioForTests();
    const fresh = getStudioState();
    expect(fresh.openTabs).toEqual([]);
    expect(fresh.activeKey).toBeNull();
    expect(fresh.docs).toEqual({});
  });
});
