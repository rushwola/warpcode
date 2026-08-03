/**
 * 欢迎消息：新会话（消息列表为空）时显示。
 *
 * 展示名称、版本号、简介；未配置时多一行配置引导。
 * 只是静态展示，不拦截用户输入。
 */

import { h } from "preact";

type Props = {
  version: string;
  onOpenSettings: () => void;
};

export function WelcomeMessage({ version, onOpenSettings }: Props) {
  return h("div", { class: "welcome" }, [
    h("div", { key: "title", style: "font-weight:600;font-size:14px;margin-bottom:4px" }, [
      "Warpcode",
      version ? h("span", { key: "ver", style: "font-weight:400;opacity:0.6;font-size:12px;margin-left:6px" }, `v${version}`) : null,
    ]),
    h("div", { key: "desc", style: "font-size:12px;opacity:0.75;line-height:1.5;margin-bottom:8px" },
      "本地编程 Agent，支持文件读写、命令执行、网络检索。"),
    h("div", { key: "hint", style: "font-size:12px;opacity:0.75" }, [
      "开始使用前请先",
      h("a", {
        key: "link",
        href: "#",
        onClick: (e: Event) => {
          e.preventDefault();
          onOpenSettings();
        },
        style: "color:var(--vscode-textLink-foreground);cursor:pointer;text-decoration:none",
      }, "配置 API Key 和模型"),
      "。",
    ]),
  ]);
}
