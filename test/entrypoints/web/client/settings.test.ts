// @vitest-environment jsdom
/**
 * 系统设置 store 测试（β2 dogfood 分区字号）。
 * 纯函数部分（档位表/parse/继承链解析）与有状态部分（外部 store、localStorage、CSS 变量）
 * 同文件覆盖；模块懒初始化 + afterEach reset 保证用例间互不污染。
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  BASE_BODY_PX,
  DEFAULT_FONT_SCALE_ID,
  FONT_LADDER,
  FONT_SCALE_OPTIONS,
  REGION_IDS,
  applyFontScale,
  clearFontScale,
  getSettings,
  loadSettings,
  parseSettings,
  resetSettingsForTests,
  resolveEffectiveScale,
  resolveEffectiveScaleId,
  resolveFontScale,
  subscribeSettings,
  updateSettings,
  type ClientSettings,
  type RegionSettings,
} from "../../../../src/entrypoints/web/client/src/lib/settings.js";

const STORAGE_KEY = "warpcode-web-settings";

/** 最小内存 Storage 替身：验证注入路径，不依赖浏览器全局可用性。 */
function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: (key) => void map.delete(key),
    clear: () => map.clear(),
    key: () => null,
    get length() {
      return map.size;
    },
  } as Storage;
}

afterEach(() => {
  localStorage.clear();
  resetSettingsForTests();
});

describe("v2 web client 设置：字号档位表", () => {
  it("五档 id 唯一、乘数严格递增，标准档为 1.0 且是默认 id", () => {
    expect(FONT_SCALE_OPTIONS).toHaveLength(5);
    const ids = FONT_SCALE_OPTIONS.map((option) => option.id);
    expect(new Set(ids).size).toBe(5);
    for (let i = 1; i < FONT_SCALE_OPTIONS.length; i += 1) {
      expect(FONT_SCALE_OPTIONS[i].scale).toBeGreaterThan(FONT_SCALE_OPTIONS[i - 1].scale);
    }
    expect(resolveFontScale(DEFAULT_FONT_SCALE_ID).scale).toBe(1);
  });

  it("bodyPx 等于基准 15px 乘乘数并保留一位小数", () => {
    const byId = Object.fromEntries(FONT_SCALE_OPTIONS.map((option) => [option.id, option]));
    expect(byId.compact.bodyPx).toBe(13.5);
    expect(byId.standard.bodyPx).toBe(15);
    expect(byId.large.bodyPx).toBe(17.3);
    expect(byId.xlarge.bodyPx).toBe(19.5);
    expect(byId.xxlarge.bodyPx).toBe(22.5);
  });

  it("区域 id 表恰好四个且与 REGION_IDS 常量一致", () => {
    expect([...REGION_IDS]).toEqual(["sidebar", "main", "composer", "drawer"]);
  });
});

describe("v2 web client 设置：parseSettings 边界容错", () => {
  it("空输入给默认：全局标准档、四区域全部跟随（null）", () => {
    const parsed = parseSettings(null);
    expect(parsed.fontScaleId).toBe("standard");
    expect(parsed.regions).toEqual({ sidebar: null, main: null, composer: null, drawer: null });
  });

  it("兼容旧存储形状（只有 fontScaleId、没有 regions）", () => {
    const parsed = parseSettings({ fontScaleId: "large" });
    expect(parsed.fontScaleId).toBe("large");
    expect(Object.values(parsed.regions).every((value) => value === null)).toBe(true);
  });

  it("合法完整形状逐字段保留，null 是合法的显式跟随", () => {
    const parsed = parseSettings({
      fontScaleId: "standard",
      regions: { sidebar: "large", main: null, composer: "xlarge", drawer: "compact" },
    });
    expect(parsed.regions).toEqual({
      sidebar: "large",
      main: null,
      composer: "xlarge",
      drawer: "compact",
    });
  });

  it("坏值逐字段回退而非整对象拒绝", () => {
    const parsed = parseSettings({
      fontScaleId: "evil",
      regions: { sidebar: 42, main: "huge", composer: null, drawer: "large", unknown: "x" },
    });
    expect(parsed.fontScaleId).toBe("standard");
    expect(parsed.regions.sidebar).toBeNull();
    expect(parsed.regions.main).toBeNull();
    expect(parsed.regions.composer).toBeNull();
    expect(parsed.regions.drawer).toBe("large");
    // 未知区域键不进结果形状。
    expect(Object.keys(parsed.regions).sort()).toEqual([...REGION_IDS].sort());
  });

  it("null、原始值、数组等坏形状全部回退默认且不抛", () => {
    for (const raw of [undefined, 42, "large", []]) {
      expect(parseSettings(raw)).toEqual(parseSettings(null));
    }
  });
});

describe("v2 web client 设置：继承链 resolveEffectiveScaleId", () => {
  // 测试构造器：regions 允许只给部分键（生产里的 SettingsPatch 同型），缺省补齐四键 null。
  function settings(
    partial: { fontScaleId?: string; regions?: Partial<RegionSettings> } = {},
  ): ClientSettings {
    return {
      fontScaleId: partial.fontScaleId ?? "standard",
      regions: { sidebar: null, main: null, composer: null, drawer: null, ...partial.regions },
    };
  }

  it("不传区域取全局档；区域 null 回落到全局", () => {
    const s = settings({ fontScaleId: "large" });
    expect(resolveEffectiveScaleId(s)).toBe("large");
    expect(resolveEffectiveScaleId(s, "sidebar")).toBe("large");
    expect(resolveEffectiveScaleId(s, "drawer")).toBe("large");
  });

  it("区域显式档优先于全局", () => {
    const s = settings({ fontScaleId: "standard", regions: { sidebar: "xxlarge" } });
    expect(resolveEffectiveScaleId(s, "sidebar")).toBe("xxlarge");
  });

  it("composer 跟随时穿过 main：main 显式则继承 main，main 也跟随才回落全局", () => {
    const throughMain = settings({
      fontScaleId: "standard",
      regions: { main: "xlarge", composer: null },
    });
    expect(resolveEffectiveScaleId(throughMain, "composer")).toBe("xlarge");

    const bothFollow = settings({ fontScaleId: "large", regions: { main: null, composer: null } });
    expect(resolveEffectiveScaleId(bothFollow, "composer")).toBe("large");
  });

  it("composer 显式档覆盖 main，与 DOM 就近继承同构", () => {
    const s = settings({ regions: { main: "xlarge", composer: "compact" } });
    expect(resolveEffectiveScaleId(s, "composer")).toBe("compact");
  });

  it("resolveEffectiveScale 返回的档位对象带正确乘数与像素", () => {
    const s = settings({ regions: { drawer: "xxlarge" } });
    const option = resolveEffectiveScale(s, "drawer");
    expect(option.scale).toBe(1.5);
    expect(option.bodyPx).toBe(22.5);
  });
});

describe("v2 web client 设置：localStorage 持久化", () => {
  it("无存储/空存储回退默认", () => {
    expect(loadSettings(undefined)).toEqual(parseSettings(null));
    expect(loadSettings(memoryStorage())).toEqual(parseSettings(null));
    expect(loadSettings()).toEqual(parseSettings(null));
  });

  it("坏 JSON 不抛错，回退默认", () => {
    const storage = memoryStorage();
    storage.setItem(STORAGE_KEY, "{不是合法 JSON");
    expect(loadSettings(storage)).toEqual(parseSettings(null));
  });

  it("全局档更新同步通知订阅者并写回存储", () => {
    const seen: string[] = [];
    const unsubscribe = subscribeSettings(() => seen.push(getSettings().fontScaleId));

    updateSettings({ fontScaleId: "large" });
    updateSettings({ fontScaleId: "xlarge" });
    expect(seen).toEqual(["large", "xlarge"]);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}").fontScaleId).toBe("xlarge");

    unsubscribe();
    updateSettings({ fontScaleId: "compact" });
    expect(seen).toEqual(["large", "xlarge"]);
  });

  it("区域档更新只改目标区域，其他区域与全局不动", () => {
    updateSettings({ fontScaleId: "large" });
    updateSettings({ regions: { sidebar: "compact" } });
    const snapshot = getSettings();
    expect(snapshot.fontScaleId).toBe("large");
    expect(snapshot.regions.sidebar).toBe("compact");
    expect(snapshot.regions.main).toBeNull();

    // null 补丁合法：显式回到跟随。
    updateSettings({ regions: { sidebar: null } });
    expect(getSettings().regions.sidebar).toBeNull();
  });

  it("非法补丁逐字段丢弃，绝不连坐重置其他偏好", () => {
    updateSettings({ fontScaleId: "large", regions: { sidebar: "xlarge" } });
    updateSettings({ fontScaleId: "evil", regions: { sidebar: "nope", main: "compact" } });
    const snapshot = getSettings();
    // 坏全局档与坏 sidebar 档都保留现值，合法的 main 补丁正常落地。
    expect(snapshot.fontScaleId).toBe("large");
    expect(snapshot.regions.sidebar).toBe("xlarge");
    expect(snapshot.regions.main).toBe("compact");
  });

  it("getSettings 懒加载且引用稳定，reset 后模拟刷新重读存储", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ fontScaleId: "xxlarge", regions: { drawer: "large" } }),
    );
    expect(getSettings().fontScaleId).toBe("xxlarge");
    expect(getSettings()).toBe(getSettings());

    resetSettingsForTests();
    const reloaded = getSettings();
    expect(reloaded.fontScaleId).toBe("xxlarge");
    expect(reloaded.regions.drawer).toBe("large");

    // 存储被外部改坏时，新一轮懒加载回退默认。
    localStorage.setItem(STORAGE_KEY, "{坏 JSON");
    resetSettingsForTests();
    expect(getSettings()).toEqual(parseSettings(null));
  });
});

describe("v2 web client 设置：字号 token 整组写入与清除", () => {
  it("applyFontScale 把六个 token 写成字面 calc（无嵌套 var），clearFontScale 整组删除", () => {
    const root = document.createElement("html");
    applyFontScale(root, 1.3);

    // 逐 token 钉死字面形状：嵌套 var 在继承自定义属性里会绑死在声明元素（见 settings.ts 踩坑注释），
    // 这里断言 calc 里只允许出现数字，防止有人不小心退回 --w-font-scale 嵌套写法。
    for (const { name, basePx } of FONT_LADDER) {
      const value = root.style.getPropertyValue(name);
      expect(value).toBe(`calc(${basePx}px * 1.3)`);
      expect(value).not.toContain("var(");
    }

    clearFontScale(root);
    for (const { name } of FONT_LADDER) {
      expect(root.style.getPropertyValue(name)).toBe("");
    }
  });

  it("FONT_LADDER 与档位表共享 15px 正文基准，两边漂移会互相打红", () => {
    const md = FONT_LADDER.find((token) => token.name === "--w-font-md");
    expect(md?.basePx).toBe(BASE_BODY_PX);
    // 1.15 档预览像素与 token 字面 calc 同源，避免设置页预览和实际渲染各算各的。
    expect(resolveFontScale("large").bodyPx).toBe(Math.round(15 * 1.15 * 10) / 10);
  });
});
