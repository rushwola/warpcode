/**
 * useTerminalSize：响应终端尺寸变化的 React hook。
 *
 * 监听 SIGWINCH 和 stdout 的 resize 事件，返回当前终端列数和行数。
 * 用于响应式布局：小终端下折叠面板。
 */

import { useEffect, useState } from "react";

export interface TerminalSize {
  columns: number;
  rows: number;
}

function getSize(): TerminalSize {
  return {
    columns: process.stdout.columns ?? 80,
    rows: process.stdout.rows ?? 24,
  };
}

export function useTerminalSize(): TerminalSize {
  const [size, setSize] = useState<TerminalSize>(getSize);

  useEffect(() => {
    const handleResize = () => {
      setSize(getSize());
    };

    // process.stdout 在 TTY 模式下支持 resize 事件
    process.stdout.on("resize", handleResize);
    // SIGWINCH 是 POSIX 终端窗口大小变化信号
    process.on("SIGWINCH", handleResize);

    return () => {
      process.stdout.off("resize", handleResize);
      process.off("SIGWINCH", handleResize);
    };
  }, []);

  return size;
}
