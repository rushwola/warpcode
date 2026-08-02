/**
 * Singleton wrapper around acquireVsCodeApi().
 *
 * VSCode only allows calling acquireVsCodeApi() once per webview. All
 * components must import this singleton rather than calling the global
 * directly.
 */

export interface VsCodeApi {
  postMessage(msg: unknown): void;
  getState<T = unknown>(): T | undefined;
  setState<T>(state: T): void;
}

declare global {
  function acquireVsCodeApi(): VsCodeApi;
}

let singleton: VsCodeApi | undefined;

export function vscode(): VsCodeApi {
  if (!singleton) {
    singleton = acquireVsCodeApi();
  }
  return singleton;
}
