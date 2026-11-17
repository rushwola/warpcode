/**
 * 设置 store 的 React 适配 + 字号 token 应用（与 use-store.ts 同型的 useSyncExternalStore 家族）。
 *
 * 两层应用（写入细节与 CSS 踩坑见 settings.ts：整组字号 token 字面 calc，不嵌套 var）：
 *   - 全局档由 useFontScaleEffect 写到 documentElement（:root），是所有区域的兜底；
 *   - 区域档由 useRegionFontScale 返回的 ref 写到区域容器：显式档位写整组 inline token，
 *     "跟随"（null）则删掉这组 inline 属性，交回 CSS 自定义属性的自然继承。
 */
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  applyFontScale,
  clearFontScale,
  getSettings,
  resolveFontScale,
  subscribeSettings,
  type RegionId,
} from "./settings.js";

/** 订阅客户端设置快照；设置项很少，整棵订阅即可，不做 selector 切片。 */
export function useSettings(): ReturnType<typeof getSettings> {
  return useSyncExternalStore(subscribeSettings, getSettings);
}

/**
 * 全局字号 → 根 CSS 变量。main.tsx 在 createRoot 之前已做一次预绘制应用（防首屏 FOUC），
 * 这里的 effect 负责运行期改档即时生效，并顺带兜底预绘制缺失的测试环境。
 */
export function useFontScaleEffect(): void {
  const settings = useSettings();
  useEffect(() => {
    applyFontScale(document.documentElement, resolveFontScale(settings.fontScaleId).scale);
  }, [settings.fontScaleId]);
}

/**
 * 区域字号挂接：把返回的 ref 放到区域容器元素上（aside/main/div 均可）。
 *
 * 不在这里做"解析继承后的最终档位"——CSS 自定义属性本身就沿 DOM 继承，
 * null 时清除整组 inline token 即自动跟随父级（composer 的父级是 main，其余是 :root），
 * 与 settings.ts 的 REGION_PARENT 解析链互为镜像。
 */
export function useRegionFontScale(region: RegionId): (element: HTMLElement | null) => void {
  const settings = useSettings();
  const explicitId = settings.regions[region];
  const elementRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const element = elementRef.current;
    if (!element) return;
    if (explicitId === null) {
      clearFontScale(element);
    } else {
      applyFontScale(element, resolveFontScale(explicitId).scale);
    }
  }, [explicitId]);

  // 稳定引用的 ref 回调：只负责把元素存进 ref，真正的写入全在 effect 里，
  // 避免重渲染时 ref 回调身份变化导致的 detach/attach 噪音。
  return useCallback((element: HTMLElement | null) => {
    elementRef.current = element;
  }, []);
}
