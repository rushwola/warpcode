/**
 * StudioDraftStore：工作室的本地草稿态外部 store（β3，spec §8.2 两套状态分层）。
 *
 * 为什么与 ClientStore（store.ts + reducer.ts）刻意分开：
 *   - ClientStore 是服务端投影的纯折叠：帧进帧出、可回放、可经快照重建，数据真相在人体；
 *   - 本 store 装的是"还没落盘的事实"——编辑器文字、打开的 tab、脏标记、外部改动冲突。
 *     这些数据不上总线、不经 carrier、服务端零感知，刷新页面即丢（spec 显式已知边界：
 *     localStorage 存源码会与"磁盘文件是唯一真相"冲突，故不做持久化）。
 *
 * 纪律：
 *   1. 零 React / 零 DOM / 零 Date / 零 localStorage，node 环境裸跑可测（同 settings.ts）；
 *   2. CodeMirror 的 EditorView 是非序列化编辑器对象，永不进本 store，只活在 code-editor
 *      组件的 useRef 里；本 store 的 content 是纯字符串，CM 按 effect 与之单向同步；
 *   3. 所有变更不可变更新，无变化时返回同引用，满足 useSyncExternalStore 的快照契约；
 *   4. 本模块不做任何 IO：读盘/写盘由组件经 PluginFilesClient 完成，落盘成功后才调
 *      markSaved 对账——store 只负责状态语义，传输失败不会污染草稿。
 */

/** 外部改动冲突：手动刷新发现磁盘 mtime 变化且本地有脏草稿时登记。 */
export interface StudioConflict {
  /** 刷新时拉回的磁盘内容（用户选"放弃"时的回滚目标）。 */
  remoteContent: string;
  /** 磁盘版本的 mtime；对账后写回 savedMtime。 */
  remoteMtime: number;
}

/** 单个被打开文件的草稿文档。 */
export interface StudioDoc {
  /** 所属插件名；与 path 一起唯一定位文件。 */
  plugin: string;
  /** 插件内相对路径。 */
  path: string;
  /** 当前编辑器文字（可能含未保存修改）。 */
  content: string;
  /** 最近一次落盘内容：脏判定的基线，也是"放弃修改"的回滚底稿。 */
  savedContent: string;
  /** 最近一次对账的磁盘 mtime；undefined 表示从未落盘的新建文件。 */
  savedMtime: number | undefined;
  /** 脏标记：content !== savedContent。 */
  dirty: boolean;
  /** 非 null 表示检测到外部改动，等待用户裁决（覆盖/放弃）。 */
  conflict: StudioConflict | null;
}

/** 一个打开的 tab；tab 有序集合与文档表分离，切 tab 不动草稿。 */
export interface StudioTab {
  /** 与 docs 表同键。 */
  key: string;
  plugin: string;
  path: string;
}

/** 工作室草稿态快照（useSyncExternalStore 的 getSnapshot 返回值）。 */
export interface StudioState {
  /** 打开的 tab，按打开顺序排列。 */
  openTabs: StudioTab[];
  /** 当前激活 tab 的键；无打开 tab 时为 null。 */
  activeKey: string | null;
  /** 草稿文档表，键为 studioDocKey(plugin, path)。 */
  docs: Record<string, StudioDoc>;
}

/** 冲突裁决：覆盖=本地为准（保留草稿，下次保存覆写磁盘）；放弃=以磁盘为准回滚。 */
export type ConflictResolution = "overwrite" | "discard";

const INITIAL_STATE: StudioState = {
  openTabs: [],
  activeKey: null,
  docs: {},
};

/**
 * 复合键：插件名受 SAFE_NAME_PATTERN 约束（字母数字/点/下划线/连字符，不含 /），
 * 故 `${plugin}/${path}` 无歧义——path 自身的 / 不会被误切成插件名边界。
 */
export function studioDocKey(plugin: string, path: string): string {
  return `${plugin}/${path}`;
}

// ---- 极小外部 store（形态对齐 settings.ts：懒缓存 + listener Set）----

/** 懒缓存：模块 import 零状态，测试 reset 后下次读取重新初始化。 */
let current: StudioState | null = null;
const listeners = new Set<() => void>();

function getState(): StudioState {
  if (current === null) current = INITIAL_STATE;
  return current;
}

/** useSyncExternalStore 快照口：未变更时恒返回同引用。 */
export function getStudioState(): StudioState {
  return getState();
}

export function subscribeStudio(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 提交下一快照：引用替换 + 同步通知（与 settings.ts 同纪律，测试里调用后立即可断言）。 */
function commit(next: StudioState): void {
  current = next;
  for (const listener of listeners) listener();
}

/**
 * 打开文件并激活 tab。
 *
 * 已打开时**只激活、不覆盖内容**：切回旧 tab 必须原样呈现脏草稿，磁盘上的新版本
 * 只能经显式 refreshDoc 进入——任何隐式覆盖都会让用户的未保存修改无声丢失。
 * 新文档以读盘回程初始化基线（干净态）。
 */
export function openDoc(
  plugin: string,
  path: string,
  content: string,
  savedMtime: number,
): StudioState {
  const state = getState();
  const key = studioDocKey(plugin, path);
  if (state.docs[key]) {
    return setActiveTab(key);
  }
  const doc: StudioDoc = {
    plugin,
    path,
    content,
    savedContent: content,
    savedMtime,
    dirty: false,
    conflict: null,
  };
  const tab: StudioTab = { key, plugin, path };
  commit({
    openTabs: [...state.openTabs, tab],
    activeKey: key,
    docs: { ...state.docs, [key]: doc },
  });
  return getState();
}

/**
 * 新建未落盘文件的空草稿（文件树"新建文件"）。
 * savedMtime 显式 undefined 是"磁盘上还不存在"的唯一标记，保存成功后经 markSaved
 * 转入正常生命周期；同键已存在时与 openDoc 同纪律，只激活不覆盖。
 */
export function openNewDoc(plugin: string, path: string): StudioState {
  const state = getState();
  const key = studioDocKey(plugin, path);
  if (state.docs[key]) {
    return setActiveTab(key);
  }
  const doc: StudioDoc = {
    plugin,
    path,
    content: "",
    savedContent: "",
    savedMtime: undefined,
    dirty: true,
    conflict: null,
  };
  const tab: StudioTab = { key, plugin, path };
  commit({
    openTabs: [...state.openTabs, tab],
    activeKey: key,
    docs: { ...state.docs, [key]: doc },
  });
  return getState();
}

/** 切换激活 tab；键未知或本就激活时原样返回（同引用，不触发订阅）。 */
export function setActiveTab(key: string): StudioState {
  const state = getState();
  if (state.activeKey === key || !state.docs[key]) return state;
  commit({ ...state, activeKey: key });
  return getState();
}

/**
 * 记录一次编辑器文字变更，脏标记由与基线的字符串比对派生——不单独维护 dirty
 * 开关，避免"改脏后又手动改回原文"却仍显示脏点的状态不一致。
 * 冲突态不因继续编辑而消失：冲突必须由用户显式裁决，store 不替用户做决定。
 */
export function editDoc(key: string, content: string): StudioState {
  const state = getState();
  const doc = state.docs[key];
  if (!doc || doc.content === content) return state;
  const nextDoc: StudioDoc = { ...doc, content, dirty: content !== doc.savedContent };
  commit({ ...state, docs: { ...state.docs, [key]: nextDoc } });
  return getState();
}

/**
 * 落盘成功后的对账（PUT 回程只有 {path, bytes}，不带 mtime）：
 * 把当前文字提升为新基线、清脏标记与冲突。savedMtime 保留旧值不编造——
 * 冲突检测只对脏文档生效（见 refreshDoc），干净文档的 mtime 待下次手动刷新
 * 自然对账，状态上不存在假冲突窗口。
 */
export function markSaved(key: string): StudioState {
  const state = getState();
  const doc = state.docs[key];
  if (!doc) return state;
  const nextDoc: StudioDoc = {
    ...doc,
    savedContent: doc.content,
    dirty: false,
    conflict: null,
  };
  commit({ ...state, docs: { ...state.docs, [key]: nextDoc } });
  return getState();
}

/**
 * 手动刷新的对账语义（spec §8.2：外部变更不做静默合并）：
 *   - 干净文档：磁盘怎么变都直接采用，用户没有需要保护的本地文字；
 *   - 脏文档且 mtime 变化：登记冲突，草稿与磁盘版本都保留，等用户裁决；
 *   - 脏文档但 mtime 未变：磁盘没动过，无事发生；
 *   - 新建未落盘文档（无 mtime 基线）：磁盘上尚无对应文件，刷新无意义，原样返回。
 */
export function refreshDoc(
  key: string,
  remoteContent: string,
  remoteMtime: number,
): StudioState {
  const state = getState();
  const doc = state.docs[key];
  if (!doc || doc.savedMtime === undefined) return state;
  if (!doc.dirty) {
    const nextDoc: StudioDoc = {
      ...doc,
      content: remoteContent,
      savedContent: remoteContent,
      savedMtime: remoteMtime,
      conflict: null,
    };
    commit({ ...state, docs: { ...state.docs, [key]: nextDoc } });
    return getState();
  }
  if (doc.savedMtime === remoteMtime || doc.conflict) return state;
  const nextDoc: StudioDoc = {
    ...doc,
    conflict: { remoteContent, remoteMtime },
  };
  commit({ ...state, docs: { ...state.docs, [key]: nextDoc } });
  return getState();
}

/**
 * 裁决冲突：
 *   - discard（放弃本地）：接受磁盘版本，文字/基线/mtime 全部对账，回到干净态；
 *   - overwrite（本地覆盖）：保留草稿与脏标记，仅清冲突——用户随后主动保存，
 *     PUT 覆写磁盘；基线保留旧值，让保存前若磁盘再变仍能再次被 refresh 发现。
 */
export function resolveConflict(key: string, resolution: ConflictResolution): StudioState {
  const state = getState();
  const doc = state.docs[key];
  if (!doc || !doc.conflict) return state;
  const conflict = doc.conflict;
  const nextDoc: StudioDoc =
    resolution === "discard"
      ? {
          ...doc,
          content: conflict.remoteContent,
          savedContent: conflict.remoteContent,
          savedMtime: conflict.remoteMtime,
          dirty: false,
          conflict: null,
        }
      : { ...doc, conflict: null };
  commit({ ...state, docs: { ...state.docs, [key]: nextDoc } });
  return getState();
}

/**
 * 关闭 tab 并移除其草稿（关闭即丢弃未保存修改，是否先弹确认由组件决定，store 不拦）。
 * 关的是激活 tab 时激活位让给前一个 tab、没有前一个则让后一个，全关完回到 null。
 */
export function closeTab(key: string): StudioState {
  const state = getState();
  if (!state.docs[key]) return state;
  const index = state.openTabs.findIndex((tab) => tab.key === key);
  const openTabs = state.openTabs.filter((tab) => tab.key !== key);
  const docs = { ...state.docs };
  delete docs[key];
  let activeKey = state.activeKey;
  if (state.activeKey === key) {
    activeKey = openTabs.length === 0 ? null : openTabs[Math.max(0, index - 1)].key;
  }
  commit({ openTabs, activeKey, docs });
  return getState();
}

/**
 * 整插件移除时清掉它的全部 tab 与草稿（删除插件的级联）。
 * 激活 tab 被带走时按 closeTab 同规则重新定位，落在被删插件之外。
 */
export function closePlugin(plugin: string): StudioState {
  const state = getState();
  const owned = state.openTabs.filter((tab) => tab.plugin === plugin);
  if (owned.length === 0) return state;
  const ownedKeys = new Set(owned.map((tab) => tab.key));
  const openTabs = state.openTabs.filter((tab) => !ownedKeys.has(tab.key));
  const docs: Record<string, StudioDoc> = {};
  for (const [key, doc] of Object.entries(state.docs)) {
    if (!ownedKeys.has(key)) docs[key] = doc;
  }
  const activeKey =
    state.activeKey && ownedKeys.has(state.activeKey)
      ? openTabs.length > 0
        ? openTabs[0].key
        : null
      : state.activeKey;
  commit({ openTabs, activeKey, docs });
  return getState();
}

/** 取单文档快照（不存在返 undefined），供组件按 key 读草稿。 */
export function getDoc(key: string): StudioDoc | undefined {
  return getState().docs[key];
}

/** 取当前激活文档；无激活 tab 时 undefined。 */
export function getActiveDoc(): StudioDoc | undefined {
  const state = getState();
  return state.activeKey ? state.docs[state.activeKey] : undefined;
}

/** 测试专用：清掉懒缓存与订阅，模拟"刷新页面后草稿全失"的已知边界。 */
export function resetStudioForTests(): void {
  current = null;
  listeners.clear();
}
