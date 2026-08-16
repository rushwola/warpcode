/**
 * Elicitation（elicitation/create，反向请求）表单规范化。
 *
 * MCP server 可以在工具执行期间向客户端要结构化输入（例如让用户确认一个标题、
 * 选一个枚举值）。请求体形如：
 *   {
 *     title?: string, message?: string,
 *     requestedSchema: { [fieldName]: { type, description?, enum?, ... } }
 *   }
 *
 * Warpcode 只支持 form 模式：把每个字段归一成少量 UI 可直接渲染的类型，
 * 嵌套对象降级为 JSON 文本（textarea），不支持的类型直接丢弃并 warn。
 * 应答时再把 UI 收集的字符串值按字段类型 coerce 回去，组装成
 * { action: "accept", content } / decline / cancel。
 */
import { sanitizeUnicode } from "./redaction.js";

/** UI 可渲染的字段类型。 */
export type ElicitationFieldType = "string" | "number" | "boolean" | "enum" | "json";

export type ElicitationField = {
  name: string;
  type: ElicitationFieldType;
  /** 展示标签；缺省用 name。 */
  label: string;
  description?: string;
  required: boolean;
  /** type==="enum" 时的可选项。 */
  enumValues?: string[];
  /** 默认值（已按字段类型规范化）。 */
  default?: unknown;
};

export type NormalizedElicitation = {
  title: string;
  message?: string;
  fields: ElicitationField[];
};

/** UI 回传的原始值（都是字符串，boolean 可能是 "true"/"false" 或 boolean）。 */
export type ElicitationResponseContent = Record<string, unknown>;

/**
 * UI 层回给 registry 的应答（高层形态）。
 * accept 带 UI 收集的原始值，由 buildAcceptResponse 按字段类型 coerce 成 server 期望的 content。
 */
export type ElicitationAnswer =
  | { action: "accept"; values: ElicitationResponseContent }
  | { action: "decline" }
  | { action: "cancel" };

/**
 * 把 UI 回传的任意 response 归一为 ElicitationAnswer（防御式：UI 可能传错形状）。
 * 非法/缺失 action 一律降级为 cancel，避免把坏数据发给 server。
 */
export function normalizeElicitationAnswer(response: unknown): ElicitationAnswer {
  if (!response || typeof response !== "object") return { action: "cancel" };
  const r = response as Record<string, unknown>;
  if (r.action === "decline") return { action: "decline" };
  if (r.action === "cancel") return { action: "cancel" };
  if (r.action === "accept") {
    const values = r.values && typeof r.values === "object" && !Array.isArray(r.values)
      ? (r.values as ElicitationResponseContent)
      : {};
    return { action: "accept", values };
  }
  return { action: "cancel" };
}
export function toMcpElicitationResult(
  fields: ElicitationField[],
  answer: ElicitationAnswer,
): { action: "accept"; content: Record<string, unknown> } | { action: "decline" } | { action: "cancel" } {
  if (answer.action === "accept") {
    return buildAcceptResponse(fields, answer.values);
  }
  return { action: answer.action };
}

/**
 * 把 server 的 requestedSchema 归一成 UI 字段列表。
 *
 * 安全：字段名、描述、枚举值都过 Unicode 净化（去零宽/方向控制），防止 server
 * 用同形字或 bidi 欺骗诱导用户输入或误读表单。
 */
export function normalizeElicitationRequest(params: unknown): NormalizedElicitation {
  const r = (params ?? {}) as Record<string, unknown>;
  const title = typeof r.title === "string" && r.title.trim()
    ? sanitizeUnicode(r.title)
    : "MCP server requests input";
  const message = typeof r.message === "string" && r.message.trim()
    ? sanitizeUnicode(r.message)
    : undefined;

  const schema = r.requestedSchema;
  // 标准 JSON Schema 把 required 放在对象层（必填字段名数组）；elicitation 也兼容它。
  const requiredNames = new Set(
    Array.isArray(r.required) ? r.required.filter((n): n is string => typeof n === "string") : [],
  );
  const fields: ElicitationField[] = [];
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    for (const [rawName, rawDef] of Object.entries(schema as Record<string, unknown>)) {
      const name = sanitizeUnicode(rawName);
      const field = normalizeField(name, rawDef, requiredNames.has(rawName) || requiredNames.has(name));
      if (field) fields.push(field);
    }
  }

  return { title, message, fields };
}

function normalizeField(
  name: string,
  rawDef: unknown,
  parentRequired: boolean,
): ElicitationField | null {
  if (!rawDef || typeof rawDef !== "object" || Array.isArray(rawDef)) return null;
  const def = rawDef as Record<string, unknown>;
  const description = typeof def.description === "string" ? sanitizeUnicode(def.description) : undefined;
  // 必填来源：对象层 required 数组，或 per-field required: true（兼容两种约定）。
  const required = parentRequired || def.required === true;
  const label = typeof def.title === "string" ? sanitizeUnicode(def.title) : name;

  // 枚举优先（即使 type=string，带 enum 就按 enum 渲染）。
  if (Array.isArray(def.enum) && def.enum.length > 0) {
    const enumValues = def.enum
      .map((v) => (typeof v === "string" ? sanitizeUnicode(v) : String(v)))
      .filter((v) => v.length > 0);
    if (enumValues.length === 0) return null;
    return {
      name,
      type: "enum",
      label,
      description,
      required: Boolean(required),
      enumValues,
      ...(def.default !== undefined ? { default: coerceEnum(def.default, enumValues) } : {}),
    };
  }

  switch (def.type) {
    case "string":
      return {
        name, type: "string", label, description, required: Boolean(required),
        ...(typeof def.default === "string" ? { default: def.default } : {}),
      };
    case "number":
    case "integer":
      return {
        name, type: "number", label, description, required: Boolean(required),
        ...(typeof def.default === "number" ? { default: def.default } : {}),
      };
    case "boolean":
      return {
        name, type: "boolean", label, description, required: Boolean(required),
        ...(typeof def.default === "boolean" ? { default: def.default } : {}),
      };
    case "object":
    default:
      // 嵌套对象/数组/不认识的类型：降级为一段 JSON 文本，让用户/上层自行编辑。
      return {
        name,
        type: "json",
        label,
        description,
        required: Boolean(required),
        ...(def.default !== undefined && typeof def.default === "object"
          ? { default: def.default }
          : {}),
      };
  }
}

function coerceEnum(value: unknown, enumValues: string[]): string | undefined {
  const s = typeof value === "string" ? value : String(value);
  return enumValues.includes(s) ? s : enumValues[0];
}

/**
 * 把 UI 收集的应答值按字段类型 coer，组装成 server 期望的 accept 响应体。
 *
 * 空字符串 + required=false 的字段直接省略；required 字段缺失/非法时抛错
 * （调用方应转成 decline，而不是把半残数据发给 server）。
 */
export function buildAcceptResponse(
  fields: ElicitationField[],
  values: ElicitationResponseContent,
): { action: "accept"; content: Record<string, unknown> } {
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    const raw = values[field.name];
    const coerced = coerceValue(field, raw);
    if (coerced === undefined) {
      if (field.required) {
        throw new Error(`Elicitation field "${field.name}" is required.`);
      }
      continue;
    }
    content[field.name] = coerced;
  }
  return { action: "accept", content };
}

function coerceValue(field: ElicitationField, raw: unknown): unknown {
  // 空值统一视为"未填"。
  if (raw === undefined || raw === null || raw === "") return undefined;

  switch (field.type) {
    case "string":
      return String(raw);
    case "number": {
      const n = typeof raw === "number" ? raw : Number(raw);
      return Number.isFinite(n) ? n : undefined;
    }
    case "boolean":
      if (typeof raw === "boolean") return raw;
      return raw === "true" || raw === "on" || raw === "1";
    case "enum": {
      const s = String(raw);
      return field.enumValues?.includes(s) ? s : undefined;
    }
    case "json": {
      if (typeof raw === "object") return raw;
      try {
        return JSON.parse(String(raw));
      } catch {
        return undefined;
      }
    }
  }
}
