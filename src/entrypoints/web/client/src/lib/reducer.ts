/**
 * 纯 reducer：投影事件 → 不可变 UI state 的折叠规则单点（β2 M3）。
 *
 * 纪律：
 * 1. 本文件零 DOM、零 React、零 carrier——同样的输入必得同样的输出，
 *    主力测试是 node 环境的纯函数测，组件只做 jsdom 冒烟；
 * 2. 每条业务帧都进 tail（暂停态除外），聊天/权限/时间线等面再各自折叠，
 *    tail 是"发生过什么"的完整留痕，各面是特化投影；
 * 3. 导线载荷一律按 unknown 进门、在使用点结构窄化，不信任远端字段类型，
 *    坏载荷静默跳过该折叠（tail 仍留痕），绝不让一帧坏数据炸掉整个界面。
 */
import type { ProjectionEvents } from "../../../../../v2/contract/events.js";
import {
  INITIAL_STATE,
  PLUGIN_EVENT_LIMIT,
  TAIL_LIMIT,
  type AssistantBlock,
  type AssistantChatMessage,
  type BuildResultView,
  type ChatMessage,
  type ClientPluginEntry,
  type UserChatMessage,
  type ClientAction,
  type ClientState,
  type EventTailRow,
  type PluginEnvelope,
  type ToolCallView,
} from "./state.js";
import type {
  BuildDiagnostic,
  DebugSnapshot,
  WireTurnState,
  WireUsage,
} from "./contract.js";

/** 安全收窄助手：只认普通对象，数组/null 不算。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

/**
 * 窄化单条构建诊断；坏条目返回 undefined 由上层过滤。
 * 诊断要直接喂给 CodeMirror lint 装饰，坏数据宁可丢也不许进编辑器管线。
 */
function narrowBuildDiagnostic(value: unknown): BuildDiagnostic | undefined {
  const record = asRecord(value);
  if (
    !record ||
    typeof record.file !== "string" ||
    typeof record.line !== "number" ||
    typeof record.column !== "number" ||
    typeof record.text !== "string" ||
    (record.target !== "host" && record.target !== "client")
  ) {
    return undefined;
  }
  return {
    file: record.file,
    line: record.line,
    column: record.column,
    text: record.text,
    target: record.target,
    ...(typeof record.length === "number" ? { length: record.length } : {}),
    ...(typeof record.lineText === "string" ? { lineText: record.lineText } : {}),
  };
}

/** tail 入列：超限时丢最老行，保持近 TAIL_LIMIT 行。 */
function pushTail(state: ClientState, row: EventTailRow): EventTailRow[] {
  if (state.tailPaused) return state.tail;
  const next = [...state.tail, row];
  return next.length > TAIL_LIMIT ? next.slice(next.length - TAIL_LIMIT) : next;
}

/** 找当前 turn 对应的助手气泡（textDelta 等帧不带 turnId，靠状态镜像定位）。 */
function findActiveAssistant(messages: ChatMessage[], turnId?: string): number {
  if (!turnId) return -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "assistant" && messages[i].turnId === turnId) return i;
  }
  return -1;
}

/**
 * textDelta 折叠：尾块是 text 就并入（连续文本保持同块，markdown 解析不被逐片切断），
 * 尾块是 tool（或尚无块）则新开 text 块——工具调用由此天然切断文本，
 * 工具后的第一段文本成为独立块，块序即事件时间序。
 */
function appendTextDelta(blocks: AssistantBlock[], delta: string): AssistantBlock[] {
  const last = blocks[blocks.length - 1];
  if (last && last.kind === "text") {
    const next = blocks.slice();
    next[next.length - 1] = { kind: "text", text: last.text + delta };
    return next;
  }
  return [...blocks, { kind: "text", text: delta }];
}

/** 按 toolCallId 不可变 patch 工具块；未命中时原样返回（坏帧/迟到帧不改状态）。 */
function patchToolBlock(
  blocks: AssistantBlock[],
  toolCallId: string,
  patch: (call: ToolCallView) => ToolCallView,
): AssistantBlock[] {
  return blocks.map((block) =>
    block.kind === "tool" && block.call.toolCallId === toolCallId
      ? { kind: "tool", call: patch(block.call) }
      : block,
  );
}

/** 不可变更新当前助手气泡；找不到时原样返回（坏帧/迟到帧不产生假气泡）。 */
function patchActiveAssistant(
  state: ClientState,
  patch: (message: AssistantChatMessage) => AssistantChatMessage,
): ClientState {
  const index = findActiveAssistant(state.messages, state.turn.currentTurnId);
  if (index < 0) return state;
  const current = state.messages[index];
  // findActiveAssistant 已按 role==="assistant" 过滤，这里判别收窄让类型系统相信，
  // 同时防住未来索引逻辑被改坏时把 user 气泡误传进 assistant patch。
  if (current.role !== "assistant") return state;
  const messages = state.messages.slice();
  messages[index] = patch(current);
  return { ...state, messages };
}

/** turn 终态事件统一清扫挂起权限：一个 turn 同时最多一个询问，终态后卡片不可再点。 */
function sweepPermissions(state: ClientState): ClientState {
  return state.permissions.length === 0 ? state : { ...state, permissions: [] };
}

// ───────────────────────── 业务帧按事件名折叠 ─────────────────────────

function foldFrame(
  state: ClientState,
  seq: number,
  event: string,
  payload: unknown,
  // 帧到达时刻由 store 盖戳后透传：reducer 不读系统时钟，同 state+action 必得同输出。
  receivedAt: number,
): ClientState {
  const tailed: ClientState = {
    ...state,
    tail: pushTail(state, { seq, event, payload }),
    // seq:0"当下帧"不推进水位；seq>0 单调取大（乱序/重传兜底）。
    lastSeq: seq > 0 ? Math.max(state.lastSeq, seq) : state.lastSeq,
  };

  switch (event) {
    case "userMessageStarted": {
      const data = asRecord(payload);
      const turnId = data?.turnId;
      const text = data?.text;
      if (typeof turnId !== "string" || typeof text !== "string") return tailed;

      // 防御性幂等：同一 turnId 的用户帧不重复建泡。正常路径下 seq 闸门已拦住
      // 重连重叠帧，这里兜的是环回放与本地折叠状态不一致的极端情况。
      if (tailed.messages.some((m) => m.role === "user" && m.turnId === turnId)) {
        return tailed;
      }

      // 实时路径：发送时本地已乐观插入一条无 turnId 的 pending 用户气泡。
      // 单 turn 互斥保证任一时刻至多一条用户消息在飞，故从尾部反向找最近一条
      // 未配对用户气泡即可唯一定位；文本一致才"认领"——补 turnId 并置 done。
      // 文本不一致（理论上不应发生，服务端回声就是指令里那份 trim 后文本）时
      // 不认领，落到下方按帧重建，宁可多一条也不做错误归属。
      let adoptIndex = -1;
      let adoptCandidate: UserChatMessage | undefined;
      for (let i = tailed.messages.length - 1; i >= 0; i -= 1) {
        const candidate = tailed.messages[i];
        if (candidate.role === "user" && candidate.turnId === undefined) {
          adoptIndex = i;
          adoptCandidate = candidate;
          break;
        }
      }
      // 索引访问不继承循环内的判别收窄，用显式收窄过的局部变量做文本比对。
      if (adoptCandidate && adoptCandidate.text === text) {
        const messages = tailed.messages.slice();
        // 只补 turnId/状态：createdAt 保留乐观气泡的发送时刻，不被帧到达时刻覆盖。
        messages[adoptIndex] = { ...adoptCandidate, turnId, status: "done" };
        return { ...tailed, messages };
      }

      // 回放路径（刷新/新标签页/无本地乐观态的其他接线）：环里有帧、本地没泡，
      // 按帧重建。帧序保证它先于同 turnId 的 turnStarted 到达，直接 append 即得到
      // "先用户后助手"的正确对话次序，无需插入逻辑。时间只能取帧到达时刻（β2 语义）。
      const message: ChatMessage = {
        localId: `user-${turnId}`,
        turnId,
        role: "user",
        text,
        status: "done",
        createdAt: receivedAt,
      };
      return { ...tailed, messages: [...tailed.messages, message] };
    }

    case "turnStarted": {
      const turnId = asRecord(payload)?.turnId;
      if (typeof turnId !== "string") return tailed;
      const message: ChatMessage = {
        localId: `assistant-${turnId}`,
        turnId,
        role: "assistant",
        status: "streaming",
        blocks: [],
        // 助手消息时间 = turnStarted 帧到达时刻，即模型开始工作的客户端可见时点。
        createdAt: receivedAt,
      };
      return {
        ...tailed,
        turn: { ...tailed.turn, currentTurnId: turnId, lastError: undefined },
        messages: [...tailed.messages, message],
      };
    }

    case "textDelta": {
      const text = asRecord(payload)?.text;
      if (typeof text !== "string") return tailed;
      return patchActiveAssistant(tailed, (message) => ({
        ...message,
        blocks: appendTextDelta(message.blocks, text),
      }));
    }

    case "usage": {
      const usage = asRecord(payload)?.usage;
      const record = asRecord(usage);
      if (!record) return tailed;
      const wireUsage: WireUsage = {
        inputTokens: Number(record.inputTokens ?? 0),
        outputTokens: Number(record.outputTokens ?? 0),
        totalTokens: Number(record.totalTokens ?? 0),
      };
      return patchActiveAssistant(tailed, (message) => ({ ...message, usage: wireUsage }));
    }

    case "toolCallStarted": {
      const data = asRecord(payload);
      // 先收窄成显式 string 局部变量：索引访问的 typeof 守卫不会透进对象字面量。
      const toolCallId = data?.toolCallId;
      const name = data?.name;
      if (typeof toolCallId !== "string" || typeof name !== "string") {
        return tailed;
      }
      // 工具块 append 到 blocks 尾部：若当前尾块是 text，文本流就此切断，
      // 后续 textDelta 会另起新 text 块——时间交错由 append 序天然表达。
      const toolBlock: AssistantBlock = {
        kind: "tool",
        call: { toolCallId, name, status: "running", isError: false },
      };
      return patchActiveAssistant(tailed, (message) => ({
        ...message,
        blocks: [...message.blocks, toolBlock],
      }));
    }

    case "toolCallFinished": {
      const data = asRecord(payload);
      if (!data || typeof data.toolCallId !== "string") return tailed;
      // 显式 string 局部变量：Record 属性的 typeof 收窄不穿透进下方闭包。
      const toolCallId = data.toolCallId;
      return patchActiveAssistant(tailed, (message) => ({
        ...message,
        blocks: patchToolBlock(message.blocks, toolCallId, (call) => ({
          ...call,
          status: "finished",
          isError: data.isError === true,
          outputBytes: typeof data.outputBytes === "number" ? data.outputBytes : undefined,
          redacted: data.redacted === true || undefined,
          truncated: data.truncated === true || undefined,
        })),
      }));
    }

    case "permissionRequested": {
      const data = asRecord(payload);
      if (!data || typeof data.requestId !== "string") return tailed;
      // 同一 requestId 重复投影不重复建卡（重连回放可能重放该帧）。
      if (tailed.permissions.some((item) => item.requestId === data.requestId)) return tailed;
      return {
        ...tailed,
        permissions: [
          ...tailed.permissions,
          { requestId: data.requestId, payload: payload as ProjectionEvents["permissionRequested"] },
        ],
      };
    }

    case "statusChanged": {
      const turnState = asRecord(payload)?.state;
      if (typeof turnState !== "string") return tailed;
      return {
        ...tailed,
        turn: { ...tailed.turn, state: turnState as WireTurnState },
      };
    }

    case "turnComplete": {
      const reason = asRecord(payload)?.reason;
      const swept = sweepPermissions(tailed);
      return patchActiveAssistant(
        { ...swept, turn: { ...swept.turn, state: "done" } },
        (message) => ({
          ...message,
          status: "done",
          ...(typeof reason === "string" ? { reason } : {}),
        }),
      );
    }

    case "turnAborted": {
      const swept = sweepPermissions(tailed);
      return patchActiveAssistant(
        { ...swept, turn: { ...swept.turn, state: "aborting" } },
        (message) => ({ ...message, status: "aborted" }),
      );
    }

    case "turnError": {
      const data = asRecord(payload);
      const errorRecord = asRecord(data?.error);
      const error = {
        name: typeof errorRecord?.name === "string" ? errorRecord.name : "Error",
        message: typeof errorRecord?.message === "string" ? errorRecord.message : String(data?.error),
      };
      const swept = sweepPermissions(tailed);
      return patchActiveAssistant(
        { ...swept, turn: { ...swept.turn, state: "error", lastError: error } },
        (message) => ({ ...message, status: "error", error }),
      );
    }

    case "turnTimeline": {
      const data = asRecord(payload);
      if (!data || typeof data.turnId !== "string" || !Array.isArray(data.segments)) {
        return tailed;
      }
      // 同 turnId 重放时整组替换（重连快照与实时帧可能各来一次）。
      const timelines = tailed.timelines.filter((item) => item.turnId !== data.turnId);
      timelines.push({
        turnId: data.turnId,
        segments: data.segments as TimelineSegments,
        toolRuns: Array.isArray(data.toolRuns) ? (data.toolRuns as TimelineToolRuns) : [],
        ...(asRecord(data.usage) ? { usage: data.usage as WireUsage } : {}),
      });
      return { ...tailed, timelines };
    }

    case "pluginBuildResult": {
      const data = asRecord(payload);
      if (
        !data ||
        typeof data.requestId !== "string" ||
        typeof data.name !== "string" ||
        typeof data.ok !== "boolean" ||
        !Array.isArray(data.diagnostics) ||
        !Array.isArray(data.targets)
      ) {
        return tailed;
      }
      const diagnostics = data.diagnostics
        .map(narrowBuildDiagnostic)
        .filter((item): item is BuildDiagnostic => item !== undefined);
      const targets = data.targets.filter(
        (target): target is "host" | "client" => target === "host" || target === "client",
      );
      const bytes = asRecord(data.bundleBytes);
      const result: BuildResultView = {
        requestId: data.requestId,
        name: data.name,
        ok: data.ok,
        diagnostics,
        targets,
        // bundleBytes 是成功帧的可选字段：host 字节数都不是 number 时整个字段省略。
        ...(bytes && typeof bytes.host === "number"
          ? {
              bundleBytes: {
                host: bytes.host,
                ...(typeof bytes.client === "number" ? { client: bytes.client } : {}),
              },
            }
          : {}),
      };
      // 按插件名覆盖：同一插件多次构建只留最新一次；环回放重放也是同值覆盖，无 append 膨胀。
      return { ...tailed, buildResults: { ...tailed.buildResults, [data.name]: result } };
    }

    case "pluginLoaded": {
      const data = asRecord(payload);
      if (!data || typeof data.name !== "string" || typeof data.ref !== "string") return tailed;
      const clientRecord = asRecord(data.client);
      if (
        !clientRecord ||
        typeof clientRecord.entry !== "string" ||
        typeof clientRecord.artifactHash !== "string"
      ) {
        // host-only 装载（含双半 reload 成 host-only 的形态切换）：同名旧条目必须清掉，
        // 否则 iframe 宿主会拿着失效 hash 挂一个服务端已 404 的构件。
        if (!(data.name in tailed.clientPlugins)) return tailed;
        const nextPlugins = { ...tailed.clientPlugins };
        delete nextPlugins[data.name];
        return { ...tailed, clientPlugins: nextPlugins };
      }
      const entry: ClientPluginEntry = {
        name: data.name,
        ref: data.ref,
        client: { entry: clientRecord.entry, artifactHash: clientRecord.artifactHash },
      };
      // 按 name 幂等覆盖：环回放/重连同帧重放不产生重复项，是偏差 1 客户端表的安全前提。
      return { ...tailed, clientPlugins: { ...tailed.clientPlugins, [data.name]: entry } };
    }

    case "pluginUnloaded": {
      const data = asRecord(payload);
      if (!data || typeof data.name !== "string") return tailed;
      // 无条目可删时原样返回：host-only 插件的卸载不该产生无意义的 state 新引用。
      if (!(data.name in tailed.clientPlugins)) return tailed;
      const nextPlugins = { ...tailed.clientPlugins };
      delete nextPlugins[data.name];
      return { ...tailed, clientPlugins: nextPlugins };
    }

    case "pluginEvent": {
      // 信封形状硬校验：插件自定义 UI 的唯一通道，坏信封不许进槽位数据源（tail 仍留痕）。
      const data = asRecord(payload);
      if (typeof data?.plugin !== "string" || typeof data.kind !== "string") return tailed;
      const envelope: PluginEnvelope = { plugin: data.plugin, kind: data.kind, payload: data.payload };
      const next = [...tailed.pluginEvents, envelope];
      return {
        ...tailed,
        pluginEvents:
          next.length > PLUGIN_EVENT_LIMIT ? next.slice(next.length - PLUGIN_EVENT_LIMIT) : next,
      };
    }

    default:
      // 其余事件（segment*/meridianRun/logEntry/pluginLoadError/pluginTrustDenied/
      // pluginList/config*/debugResult）已统一进 tail，不做特化折叠；
      // 装配/时间线面走快照通道取数，工作室构建结果与 client 半表在上面三个 case 折叠。
      return tailed;
  }
}

// 下面两个别名只服务本文件内 turnTimeline 的结构拷贝，避免从内核边界外引类型。
type TimelineSegments = Array<{ meridian: string; slot: string; durationMs: number }>;
type TimelineToolRuns = Array<{ name: string; durationMs: number; isError: boolean }>;

// ───────────────────────── 快照与本地动作 ─────────────────────────

function foldSnapshot(state: ClientState, data: DebugSnapshot): ClientState {
  if (!("available" in data) || data.available === false) {
    // 观测人体缺席：三面空态由 observabilityAvailable=false 驱动，对话面不受影响。
    return { ...state, observabilityAvailable: false };
  }
  if (data.query === "assembly") {
    return { ...state, assembly: data.assembly, observabilityAvailable: true };
  }
  if (data.query === "timeline") {
    return { ...state, timelines: data.timelines, observabilityAvailable: true };
  }
  if (data.query === "turnState") {
    return {
      ...state,
      observabilityAvailable: true,
      turn: {
        ...state.turn,
        ...(data.turn.currentTurnId ? { currentTurnId: data.turn.currentTurnId } : {}),
        state: data.turn.state,
        ...(data.turn.lastError ? { lastError: { ...data.turn.lastError } } : {}),
      },
    };
  }
  // messages 快照由 store 映射成 toolDetail 动作再进门，reducer 不直接消费。
  return state;
}

/**
 * 折叠入口。纯函数：同 state + 同 action 必得同输出，不碰任何外部状态。
 */
export function reduce(state: ClientState = INITIAL_STATE, action: ClientAction): ClientState {
  switch (action.type) {
    case "frame":
      return foldFrame(state, action.seq, action.event, action.payload, action.receivedAt);

    case "hello":
      return {
        ...state,
        hello: action.payload,
        observabilityAvailable: action.payload.ringSize !== null,
      };

    case "gap":
      // _gap：增量水位失效，等快照三连重建；store 负责立刻发起重建并复位本标志。
      return { ...state, gapPending: true };

    case "connection":
      return { ...state, connection: action.status };

    case "snapshot":
      return foldSnapshot(state, action.data);

    case "userMessageSent":
      return {
        ...state,
        messages: [
          ...state.messages,
          {
            localId: action.localId,
            role: "user",
            text: action.text,
            status: "pending",
            createdAt: action.createdAt,
          },
        ],
      };

    case "permissionResolved":
      return {
        ...state,
        permissions: state.permissions.filter((item) => item.requestId !== action.requestId),
      };

    case "toolDetail":
      return {
        ...state,
        // 保持"跨全部 assistant 消息全局按 toolCallId 回填"的既有行为
        //（store.test 锁定：同 id 可能在历史 turn 的块里，不限定单条消息）。
        messages: state.messages.map((message) =>
          message.role !== "assistant"
            ? message
            : {
                ...message,
                blocks: patchToolBlock(message.blocks, action.toolCallId, (call) => ({
                  ...call,
                  detail: action.detail,
                })),
              },
        ),
      };

    case "setTailPaused":
      return { ...state, tailPaused: action.paused };

    case "setView":
      return { ...state, view: { ...state.view, ...action.view } };

    case "gapResolved":
      // 快照三连重建完成：红态复位，增量通道重新可信。
      return { ...state, gapPending: false };

    case "transportError":
      return { ...state, transportError: action.message };

    case "transportErrorCleared":
      return state.transportError === undefined
        ? state
        : { ...state, transportError: undefined };

    case "materialsReceived":
      // 素材目录整体替换：查询是全量语义，最新一次 materialsResult 即当前真相。
      return { ...state, materials: action.items };

    default:
      return state;
  }
}
