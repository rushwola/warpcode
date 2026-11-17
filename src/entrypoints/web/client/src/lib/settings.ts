/**
 * 纯客户端偏好设置（β2 dogfood：IDEA 式系统设置——分区字号缩放）。
 *
 * 边界（与 lib/store.ts 的 ClientStore 刻意分开两套 store）：
 *   - ClientStore 镜像服务端投影，断线可经快照/环重建，数据真相源在人体；
 *   - 本模块的设置只活在本机浏览器：不上总线、不经 carrier、服务端零感知，
 *     与视图三态（use-store.ts）同属"纯客户端持久化"家族，共用 localStorage 静默降级纪律。
 *
 * 分区模型（dogfood 第二轮反馈：全局一档不够，五个区域要能各自调）：
 *   全局档写在 :root，四个区域档写在各自容器元素上，靠 CSS 自定义属性的**继承**生效——
 *   容器覆写字号 token 后整棵子树等比缩放，组件零感知。区域存 null 表示"跟随全局"，
 *   不写 inline 变量，恢复自然继承。composer 嵌套在 main 内部，它的跟随链要穿过 main
 *   （见 REGION_PARENT 与 resolveEffectiveScaleId），与 DOM 继承事实严格同构。
 *
 * CSS 踩坑（headless Chrome 实测，勿再踩）：不能用"token 内嵌 --w-font-scale 再在子元素
 * 覆写 scale 变量"的写法——自定义属性里的 var() 引用在**声明元素的 computed value 阶段**
 * 就被绑定替换，:root 的 --w-font-md: calc(15px * var(--w-font-scale)) 继承到子树时，
 * 内部引用已绑死成 root 的 scale=1，子元素覆写 --w-font-scale 完全不生效。
 * 正解是区域容器直接覆写六个字号 token 本身（字面值 calc、无嵌套 var），见 FONT_LADDER。
 *
 * 形态是一个极小的外部 store（状态 + 订阅 + 持久化），不 import React；
 * 唯一的 DOM 副作用 applyFontScale/clearFontScale 显式接收元素，模块加载期不碰浏览器全局，
 * 因而 node 环境也能安全 import 并测试其纯函数部分（conformance 支架复用 client/lib 的前提）。
 */

/** 一个离散字号档。刻意不做自由滑杆：离散档可静态枚举、可测试、跨刷新无浮点漂移。 */
export interface FontScaleOption {
  /** 稳定标识；localStorage 只存 id 不存乘数，读取时走枚举白名单，拒绝外部注入值。 */
  id: string;
  /** 缩放乘数；1 即 tokens.css 的设计基准（正文 15px），落地时乘进整组字号 token。 */
  scale: number;
  /** 设置页展示名。 */
  label: string;
  /** 该档下正文的实际像素（基准 15px × scale，保留一位小数），用于设置页预览说明。 */
  bodyPx: number;
}

/** tokens.css 中 --w-font-md 的基准像素；改动需与 tokens.css 同步，注释互相点名。 */
export const BASE_BODY_PX = 15;

function makeOption(id: string, scale: number, label: string): FontScaleOption {
  return { id, scale, label, bodyPx: Math.round(BASE_BODY_PX * scale * 10) / 10 };
}

/**
 * 五档缩放表：0.9 给信息密度偏好者，1.0 为设计基准，1.15+ 回应 dogfood
 * "高分辨率屏上 15px 仍显小"的反馈——最大 1.5× 时正文 22.5px，与原 --w-font-xl 齐平。
 */
export const FONT_SCALE_OPTIONS: readonly FontScaleOption[] = [
  makeOption("compact", 0.9, "紧凑"),
  makeOption("standard", 1, "标准（推荐）"),
  makeOption("large", 1.15, "大号"),
  makeOption("xlarge", 1.3, "特大"),
  makeOption("xxlarge", 1.5, "超大"),
];

/** 标准档在表中的下标，resolveFontScale 的兜底也指向它。 */
const STANDARD_INDEX = 1;

export const DEFAULT_FONT_SCALE_ID = "standard";
const SETTINGS_STORAGE_KEY = "warpcode-web-settings";

/**
 * 字号阶梯的 token 名与基准像素（与 tokens.css 的 :root 静态阶梯一一对应，改一处必须改另一处）。
 *
 * 区域缩放的唯一落地方式：把整组 token 以字面值 `calc(<base>px * <scale>)` 写到目标元素
 * inline style 上——值里不含嵌套 var 引用，继承下去的就是替换后的确定值（见文件头踩坑注释）。
 * 组件侧 45 处 font-size: var(--w-font-*) 声明因此零改动。
 */
export const FONT_LADDER = [
  { name: "--w-font-2xs", basePx: 12 },
  { name: "--w-font-xs", basePx: 13 },
  { name: "--w-font-sm", basePx: 14 },
  { name: "--w-font-md", basePx: BASE_BODY_PX },
  { name: "--w-font-lg", basePx: 18 },
  { name: "--w-font-xl", basePx: 22 },
] as const;

/** 四个可独立调字号的区域；id 即容器语义，React 接线点见 use-settings.ts。 */
export type RegionId = "sidebar" | "main" | "composer" | "drawer";

export const REGION_IDS = ["sidebar", "main", "composer", "drawer"] as const satisfies readonly RegionId[];

/** 区域设置：显式档位 id，或 null（跟随继承链上的下一档）。 */
export type RegionSettings = Record<RegionId, string | null>;

/** 客户端设置的持久化形状；后续偏好项（主题等）按新字段增量加入，解析保持宽容。 */
export interface ClientSettings {
  /** 全局档位：写在 :root，是一切区域的最终兜底。 */
  fontScaleId: string;
  regions: RegionSettings;
}

function emptyRegions(): RegionSettings {
  return { sidebar: null, main: null, composer: null, drawer: null };
}

export const DEFAULT_SETTINGS: ClientSettings = {
  fontScaleId: DEFAULT_FONT_SCALE_ID,
  regions: emptyRegions(),
};

/**
 * 区域的继承父链，镜像 DOM 事实：sidebar/main/drawer 是壳层直接子树，父级就是 :root；
 * composer 嵌套在 main 容器内部，main 覆写变量时 composer 天然继承——
 * 故 composer 选"跟随"时的实际档位要先问 main，再回到全局。
 */
const REGION_PARENT: Record<RegionId, RegionId | null> = {
  sidebar: null,
  main: null,
  drawer: null,
  composer: "main",
};

function isFontScaleId(id: unknown): id is string {
  return typeof id === "string" && FONT_SCALE_OPTIONS.some((option) => option.id === id);
}

/** 按 id 取档；未知 id 不抛错，静默回退标准档（坏持久化/旧版本数据的容忍路径）。 */
export function resolveFontScale(id: string | undefined): FontScaleOption {
  if (id !== undefined) {
    const hit = FONT_SCALE_OPTIONS.find((option) => option.id === id);
    if (hit) return hit;
  }
  return FONT_SCALE_OPTIONS[STANDARD_INDEX];
}

/**
 * 解析区域**实际生效**的档位 id（设置页预览与 DOM 继承用同一套逻辑，避免预览骗人）。
 * 不传 region 即全局档；区域为 null 时沿 REGION_PARENT 上溯，最终落到全局。
 */
export function resolveEffectiveScaleId(settings: ClientSettings, region?: RegionId): string {
  if (region === undefined) return settings.fontScaleId;
  let current: RegionId | null = region;
  while (current !== null) {
    const explicit = settings.regions[current];
    if (explicit !== null) return explicit;
    current = REGION_PARENT[current];
  }
  return settings.fontScaleId;
}

/** resolveEffectiveScaleId 的档位对象版，设置页直接取 scale/bodyPx。 */
export function resolveEffectiveScale(
  settings: ClientSettings,
  region?: RegionId,
): FontScaleOption {
  return resolveFontScale(resolveEffectiveScaleId(settings, region));
}

/**
 * 纯函数：任意未知输入 → 合法设置。入口边界容错，坏数据逐字段回退而不是整对象拒绝，
 * 与 reducer 对投影帧 payload 的宽化纪律一致；同时兼容无 regions 字段的旧存储形状。
 */
export function parseSettings(raw: unknown): ClientSettings {
  const regions = emptyRegions();
  let fontScaleId = DEFAULT_FONT_SCALE_ID;
  if (raw && typeof raw === "object") {
    const record = raw as { fontScaleId?: unknown; regions?: unknown };
    if (isFontScaleId(record.fontScaleId)) fontScaleId = record.fontScaleId;
    if (record.regions && typeof record.regions === "object") {
      const rawRegions = record.regions as Record<string, unknown>;
      for (const id of REGION_IDS) {
        // null 是合法值（显式跟随）；非 null 必须过枚举白名单，坏值静默回退 null。
        if (rawRegions[id] === null || isFontScaleId(rawRegions[id])) {
          regions[id] = rawRegions[id] as string | null;
        }
      }
    }
  }
  return { fontScaleId, regions };
}

/** 兜底取 localStorage：某些隐私模式下直接访问全局就会抛，收敛成 undefined。 */
function safeLocalStorage(): Storage | undefined {
  try {
    return localStorage;
  } catch {
    return undefined;
  }
}

/**
 * 读设置；storage 参数仅为测试注入而存在，生产路径走全局 localStorage。
 * 不可用/坏 JSON 静默回退默认——设置加载失败永远不该阻塞应用启动。
 */
export function loadSettings(storage: Storage | undefined = safeLocalStorage()): ClientSettings {
  if (!storage) return parseSettings(null);
  try {
    const raw = storage.getItem(SETTINGS_STORAGE_KEY);
    return raw ? parseSettings(JSON.parse(raw)) : parseSettings(null);
  } catch {
    return parseSettings(null);
  }
}

/** 写回设置；与 loadSettings 配对，失败静默（本次会话仍生效，只是刷新不保持）。 */
function persist(settings: ClientSettings): void {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // 隐私模式/配额满：内存态照常更新，持久化降级为 no-op。
  }
}

// ---- 极小外部 store（React 适配在 use-settings.ts，本文件不 import React）----

/** 懒缓存：模块 import 不触发 localStorage 读取，保证 node 环境导入零副作用。 */
let current: ClientSettings | null = null;
const listeners = new Set<() => void>();

/** useSyncExternalStore 的 getSnapshot：未更新时返回同引用，避免多余重渲染。 */
export function getSettings(): ClientSettings {
  if (current === null) current = loadSettings();
  return current;
}

export function subscribeSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 更新补丁：全局档 + 部分区域档；字段级白名单校验，坏值丢弃、好值保留，绝不连坐。 */
export interface SettingsPatch {
  fontScaleId?: string;
  regions?: Partial<RegionSettings>;
}

/**
 * 更新设置：逐字段白名单校验 → 持久化 → 同步通知。
 * 非法/缺省字段一律保留现值——UI 只会从枚举发合法 id，拒收路径是给坏调用留的防线。
 * 通知是同步的，与 TypedEventBus 的同步投递纪律一致，测试里点击后立刻可断言。
 */
export function updateSettings(patch: SettingsPatch): ClientSettings {
  const snapshot = getSettings();
  const next: ClientSettings = {
    fontScaleId: isFontScaleId(patch.fontScaleId)
      ? patch.fontScaleId
      : snapshot.fontScaleId,
    regions: { ...snapshot.regions },
  };
  if (patch.regions) {
    for (const id of REGION_IDS) {
      const value = patch.regions[id];
      // null（跟随全局）与合法 id 都接受；undefined 表示本补丁没提这个区域，保持现值。
      if (value === null || isFontScaleId(value)) next.regions[id] = value;
    }
  }
  current = next;
  persist(next);
  for (const listener of listeners) listener();
  return next;
}

/**
 * 测试专用：清掉懒缓存与订阅，模拟"刷新后从 localStorage 重读"。
 * 生产代码不要调用——运行期没有重新加载的语义。
 */
export function resetSettingsForTests(): void {
  current = null;
  listeners.clear();
}

/**
 * 把缩放乘数落到元素：整组字号 token 写成字面 calc（无嵌套 var，见文件头踩坑注释）。
 * 元素显式传参而非模块内直取 document：入口预绘制、React effect、单测共用同一函数，
 * 模块本身保持零 DOM 全局引用。
 */
export function applyFontScale(root: HTMLElement, scale: number): void {
  for (const { name, basePx } of FONT_LADDER) {
    root.style.setProperty(name, `calc(${basePx}px * ${scale})`);
  }
}

/**
 * 移除元素上的整组局部覆写，让该区域回到 CSS 自然继承（"跟随全局/父级"的 DOM 表达）。
 * 必须六个一起删：apply 是整组写入，只删一个会留下半套阶梯的不一致状态。
 */
export function clearFontScale(root: HTMLElement): void {
  for (const { name } of FONT_LADDER) {
    root.style.removeProperty(name);
  }
}
