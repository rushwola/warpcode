/**
 * Vite 工程配置（β2 M3）。
 *
 * 本文件在 Node 侧由 Vite 自身加载转译，不属于浏览器类型面，故被 tsconfig.web.json
 * 显式 exclude；主 Node 工程也 exclude 整个 client 目录，三工程互不混编。
 *
 * dev 形态：浏览器只连 Vite dev server（5317），/api 与 /events 由 Vite 代理到
 * loopback server（默认 4317）。代理请求在 Node 侧发起，Host 自动变成 127.0.0.1:4317，
 * 天然过服务端 Host/Origin 围栏，不需要把 dev 源加进白名单（白名单不做开发期放水）。
 */
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

// 本文件位于 client/ 根，root 即文件所在目录；产物落到 client/dist 供 server 静态托管。
const clientRoot = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root: clientRoot,
  plugins: [react()],
  // 相对 root 的产物目录；server/static.ts 以 ../client/dist 锚定，两者必须一致。
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
  },
  server: {
    port: 5317,
    strictPort: true,
    proxy: {
      // 指令通道：HTTP POST。
      "/api/commands": {
        target: "http://127.0.0.1:4317",
        changeOrigin: false,
      },
      // 事件通道：下行 WebSocket，ws:true 让 Vite 代理 Upgrade 握手。
      "/api/events": {
        target: "http://127.0.0.1:4317",
        ws: true,
        changeOrigin: false,
      },
    },
  },
});
