/**
 * v0.21：Chat 头部的会话级模型选择器。
 *
 * 与"设置页里的默认模型"不同：这里切换的是**当前会话**实际使用的模型，下一条消息
 * 立即生效，默认不写配置。旁边的 ★ 按钮把当前选择显式持久化为项目默认模型。
 *
 * 下拉选项来自 config_state.models（catalog + jsonc 声明 + 当前默认），缺凭证的模型
 * 仍列出但禁用并提示去设置。要使用未列出的模型，请在设置页 Project config 的 JSONC 里
 * 把它声明到对应 provider 的 models 段。
 */

import { h } from "preact";
import { useMemo } from "preact/hooks";

/** 与 host config_state.models[number] 同构，避免跨层直接 import 内核类型。 */
export type SelectableModelOption = {
  ref: string;
  providerId: string;
  modelId: string;
  /** 真正发给上游 API 的 id；用于把"别名"和"裸写上游 id"识别成同一个模型。 */
  upstreamModelId: string;
  providerName: string;
  modelName?: string;
  hasCredential: boolean;
};

/** 当前会话正在使用的模型（来自 model_changed 消息）。 */
export type CurrentModel = {
  ref: string;
  providerId: string;
  modelId: string;
  /** 真正发给上游 API 的 id；pre-runtime seed 时可能缺省，回退按 ref 匹配。 */
  upstreamModelId?: string;
};

type Props = {
  current: CurrentModel | null;
  models: SelectableModelOption[];
  /** 切换会话模型（persist=false）；失败由 host 回 error 消息，UI 无需自己抛。 */
  onSelect: (ref: string) => void;
  /** 把当前模型持久化为项目默认（写 jsonc + 实时切换）。 */
  onSetDefault: (ref: string) => void;
  /** 缺凭证时引导用户打开设置页补 key。 */
  onOpenSettings: () => void;
};

export function ModelSelector(props: Props) {
  const { current, models, onSelect, onSetDefault, onOpenSettings } = props;

  const currentRef = current?.ref ?? "";

  // 把当前模型映射到候选清单里实际存在的那个 option 的 ref。当前模型可能以"上游 id"形式
  // 出现，而清单里是"别名"形式——两者 ref 不同但指向同一模型，这里折叠到别名 option，
  // 避免再合成一个重复选项。
  const matchedRef = useMemo(() => {
    if (!current) return "";
    const exact = models.find((m) => m.ref === current.ref);
    if (exact) return exact.ref;
    if (current.upstreamModelId) {
      const byUpstream = models.find(
        (m) =>
          m.providerId === current.providerId && m.upstreamModelId === current.upstreamModelId,
      );
      if (byUpstream) return byUpstream.ref;
    }
    return "";
  }, [models, current]);

  // 当前模型完全不在候选清单里（裸写了一个未声明的 modelId）：补一个临时选项显示它。
  const options = useMemo(() => {
    if (!currentRef) return models;
    if (matchedRef) return models;
    return [
      ...models,
      {
        ref: currentRef,
        providerId: current?.providerId ?? currentRef.split("/")[0] ?? "",
        modelId: current?.modelId ?? currentRef.slice(currentRef.indexOf("/") + 1),
        upstreamModelId: current?.upstreamModelId ?? current?.modelId ?? "",
        providerName: current?.providerId ?? "",
        hasCredential: true,
      },
    ];
  }, [models, currentRef, matchedRef, current]);

  // select 的 value：能匹配到候选就用候选 ref，否则用原始 ref（命中合成选项）。
  const selectedRef = matchedRef || currentRef;

  const handleChange = (raw: string) => {
    const chosen = options.find((m) => m.ref === raw);
    if (!chosen) return;
    if (!chosen.hasCredential) {
      // 缺凭证：不切换，提示去设置。selected 值保持原状。
      onOpenSettings();
      return;
    }
    onSelect(raw);
  };

  return h("div", { class: "model-selector", title: selectedRef || "No model selected" }, [
    // 🧠 作为模型选择的图标标签（省掉 "Model" 文字，给窄侧边栏让位）。
    h("span", { key: "icon", class: "model-icon", "aria-hidden": "true" }, "🧠"),
    h(
      "select",
      {
        key: "sel",
        class: "model-select",
        value: selectedRef,
        onChange: (e: Event) => handleChange((e.target as HTMLSelectElement).value),
        disabled: !selectedRef,
      },
      options.map((m) =>
        h(
          "option",
          { key: m.ref, value: m.ref, disabled: !m.hasCredential },
          `${labelOf(m)}${m.hasCredential ? "" : " (no key)"}`,
        ),
      ),
    ),
    // "设为默认"按钮：把当前会话模型写进项目 jsonc。持久化用规范的别名 ref（命中候选时），
    // 这样写入的 model 能对应上声明的 limit 等配置。
    h("button", {
      key: "star",
      class: "model-star",
      title: "Set as default model for this project",
      onClick: () => selectedRef && onSetDefault(selectedRef),
      disabled: !selectedRef,
    }, "★"),
  ]);
}

function labelOf(m: SelectableModelOption): string {
  const modelLabel = m.modelName?.trim() || m.modelId;
  return m.providerName ? `${m.providerName} / ${modelLabel}` : modelLabel;
}
