/**
 * Centralized logger for the VSCode extension.
 *
 * Creates a dedicated "Warpcode" output channel so our logs are easy to
 * find (console.log goes to the Extension Host channel which is very noisy).
 * Also mirrors to console for the debugger.
 */

import * as vscode from "vscode";

let channel: vscode.OutputChannel | undefined;

export function initLogger(context: vscode.ExtensionContext): void {
  channel = vscode.window.createOutputChannel("Warpcode");
  context.subscriptions.push(channel);
}

function timestamp(): string {
  return new Date().toISOString().slice(11, 23);
}

export function log(...args: unknown[]): void {
  const line = `[${timestamp()}] ${args.map(stringify).join(" ")}`;
  console.log("[warpcode]", ...args);
  channel?.appendLine(line);
}

export function error(...args: unknown[]): void {
  const line = `[${timestamp()}] ERROR ${args.map(stringify).join(" ")}`;
  console.error("[warpcode]", ...args);
  channel?.appendLine(line);
}

function stringify(value: unknown): string {
  if (value instanceof Error) return value.stack ?? value.message;
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
