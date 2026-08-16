/**
 * 默认浏览器打开器（CLI/无头环境）：调用系统命令打开 URL。
 *
 * 按平台选命令：macOS `open`、Linux `xdg-open`、Windows `start ""`。
 * 不阻塞、不抛到调用方（浏览器起不来时只 warn——授权 URL 也会经 mcpAuthRequired
 * 事件透出给 UI/CLI，用户可手动复制）。
 */
import { spawn } from "node:child_process";
import type { BrowserOpener } from "./host-services.js";

export class SystemBrowserOpener implements BrowserOpener {
  async openExternal(url: string): Promise<void> {
    const platform = process.platform;
    let command: string;
    let args: string[];
    if (platform === "darwin") {
      command = "open";
      args = [url];
    } else if (platform === "win32") {
      // Windows start 需要一个空标题占位，否则 URL 里的第一个引号段会被当作标题。
      command = "cmd";
      args = ["/c", "start", "", url];
    } else {
      command = "xdg-open";
      args = [url];
    }

    await new Promise<void>((resolve) => {
      try {
        const child = spawn(command, args, {
          detached: true,
          stdio: "ignore",
          shell: false,
        });
        child.once("error", () => resolve());
        child.unref();
        resolve();
      } catch {
        resolve();
      }
    });
  }
}
