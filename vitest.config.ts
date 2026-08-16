import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // examples/ 下的示例项目用 node:test 跑自己的测试；temp/ 是参考用的第三方源码
    // 快照（已 gitignore），都不属于 agent-loom 的测试套件。
    exclude: ["**/node_modules/**", "**/dist/**", "examples/**", "temp/**"],
  },
});
