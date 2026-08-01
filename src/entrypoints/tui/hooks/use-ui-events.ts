/**
 * useUiEvents：订阅 TuiInteractionPort 的 UiEvent，驱动 React 状态更新。
 *
 * 使用 setInterval 轮询模式（非阻塞），配合 React 的 setState 批量更新：
 * - 每帧（约 16ms）检查一次 port 队列
 * - 把所有待处理事件一次性应用到 reducer
 * - 高频 textDelta 事件会被批量处理，不会造成渲染风暴
 */

import { useEffect, useRef } from "react";
import type { TuiInteractionPort } from "../index.js";
import type { UiEvent } from "../../shared/interaction-port.js";

const POLL_INTERVAL_MS = 16; // ~60fps

export function useUiEvents(
  port: TuiInteractionPort,
  onEvent: (event: UiEvent) => void,
): void {
  // 用 ref 持有最新的 onEvent，避免 effect 频繁重启
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    const timer = setInterval(() => {
      // 批量 drain 队列中的所有事件
      let event: UiEvent | null;
      while ((event = port.pollUiEvent()) !== null) {
        onEventRef.current(event);
      }
    }, POLL_INTERVAL_MS);

    return () => {
      clearInterval(timer);
    };
  }, [port]);
}
