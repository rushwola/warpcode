import { getAllSessions } from "../../agent/session/manager.js";

/**
 * 列出所有会话。
 *
 * 这是 CLI 展示层职责：负责把 application 层返回的数据，
 * 格式化为用户友好的终端输出。
 *
 * @param cwd - 工作区根目录（用于定位 session 存储目录）
 */
export async function listSessionsCli(cwd?: string): Promise<void> {
  const sessions = await getAllSessions(cwd);

  if (sessions.length === 0) {
    console.log("暂无会话记录");
    return;
  }

  console.log(`共 ${sessions.length} 个会话：\n`);

  sessions.forEach((s, i) => {
    const displayName = s.name ?? s.id;
    const time = new Date(s.lastActiveAt).toLocaleString("zh-CN");
    console.log(`[${i + 1}] ${displayName}`);
    console.log(`    ID: ${s.id}`);
    console.log(`    模型: ${s.model}`);
    console.log(`    轮数: ${s.turnCount}`);
    console.log(`    最后活跃: ${time}`);
    console.log();
  });
}
