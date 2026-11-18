/**
 * StudioDraftStore 的 React 适配（β3，spec §8.2）。
 *
 * 与 use-settings.ts 同型：外部 store 自身不依赖 React，本文件只负责
 * useSyncExternalStore 接线。工作室组件永远经此 hook 读草稿快照，
 * 不直接持有草稿业务状态——组件本地只允许放 flight/展开等临时 UI 态。
 */
import { useSyncExternalStore } from "react";
import { getStudioState, subscribeStudio } from "./studio-draft-store.js";
import type { StudioState } from "./studio-draft-store.js";

/** 订阅整棵工作室草稿态；选择器切片请在组件内用稳定引用自取字段。 */
export function useStudioDraft(): StudioState {
  return useSyncExternalStore(subscribeStudio, getStudioState);
}
