# 发布 Warpcode VSCode 扩展

本文档说明如何把 `vscode/` 目录下的 Warpcode 扩展发布到
[Visual Studio Marketplace](https://marketplace.visualstudio.com/)。

---

## 一、前置准备（只需做一次）

### 1. 注册 Microsoft 账号与 Azure DevOps 组织

1. 用 Microsoft 账号登录 <https://marketplace.visualstudio.com/>
2. 如果还没有 Azure DevOps 组织，访问 <https://aex.dev.azure.com/> 创建一个（免费）

### 2. 创建 Personal Access Token (PAT)

1. 打开 <https://dev.azure.com/{你的组织名}/_usersSettings/tokens>
2. 点击 **New Token**
3. 填写：
   - **Name**：例如 `vsce-publish`
   - **Organization**：选 `All accessible organizations`（最稳妥）
   - **Scopes (Expiration)**：选 **Custom defined**
   - 点击 **Show all scopes**，找到 **Marketplace**，勾选 **Manage**
4. 创建后**立即复制 token**（只显示一次，丢了只能重建）

### 3. 创建 Publisher

publisher ID 必须和 `vscode/package.json` 里的 `"publisher"` 字段一致
（当前是 `rushwola`）。

1. 打开 <https://marketplace.visualstudio.com/manage>
2. 如果该 ID 还不存在，按提示创建 publisher
3. 记下 publisher ID

> 如果想换 publisher 名字，需要同时修改 `vscode/package.json` 里的 `publisher` 字段。

---

## 二、发布前的元数据检查

每次发布前确认 `vscode/package.json` 里这些字段齐全：

```json
{
  "name": "warpcode",
  "displayName": "Warpcode",
  "version": "0.18.0",
  "publisher": "rushwola",
  "description": "...",
  "license": "MIT",
  "engines": { "vscode": "^1.85.0" },
  "categories": ["Other", "Machine Learning", "Chat"],
  "keywords": ["ai", "agent", "llm", "coding", "chat"],
  "icon": "media/icon.png",
  "repository": { "type": "git", "url": "..." },
  "homepage": "...",
  "bugs": { "url": "..." }
}
```

### 硬要求（不满足 vsce 会报错或警告）

1. **图标必须是 PNG**（至少 128×128），不能是 SVG。
   当前 `vscode/media/icon.svg` 是 SVG，发布前需要转一个 `icon.png` 并在 package.json 里
   把 `icon` 字段指向它。

   转换方法（任选一种）：
   ```bash
   # 用 rsvg-convert
   rsvg-convert -w 128 -h 128 vscode/media/icon.svg -o vscode/media/icon.png

   # 或用 ImageMagick
   convert -background none -resize 128x128 vscode/media/icon.svg vscode/media/icon.png

   # 或用在线工具 / Figma / 设计软件导出
   ```

2. **`vscode/README.md` 必须存在**，它会作为插件市场页面展示。
   可以复用根目录 README，但建议针对 VSCode 用户裁剪。

3. **版本号**：每次发布新版本必须递增 `version`（遵循 semver）。
   市场不允许覆盖已发布的版本号。

### 可选但推荐

- `repository` / `homepage` / `bugs`：市场页面会显示链接
- `keywords`：帮助搜索
- `vscode/CHANGELOG.md`：市场页面的 Changelog 标签

---

## 三、本地打包验证（强烈建议每次发布前做）

```bash
# 1. 构建扩展 bundle
npm run build:vscode

# 2. 打包成 .vsix
cd vscode
npx @vscode/vsce package --no-dependencies -o warpcode.vsix
```

参数说明：
- `--no-dependencies`：不安装 npm 依赖。我们用 esbuild 已经把运行时代码
  bundle 进 `dist/extension.js`，不需要 vsce 再装依赖。
- `-o warpcode.vsix`：输出文件名。

打包成功后，在 VSCode 里自测：

1. 打开 VSCode
2. 进入 Extensions 面板（`Cmd+Shift+X`）
3. 点右上角 `...` → **Install from VSIX...**
4. 选 `vscode/warpcode.vsix`
5. 确认侧边栏、聊天、历史会话、设置、工具调用等功能正常

确认无误后再发布。

---

## 四、发布到 Marketplace

### 方式 A：用 PAT 直接发布（适合 CI 或一次性）

```bash
cd vscode
npx @vscode/vsce publish -p <你的PAT>
```

### 方式 B：先登录再发布（适合本地多次发布）

```bash
# 首次登录（会保存凭据）
npx @vscode/vsce login rushwola
# 按提示粘贴 PAT

# 之后发布不需要再输 PAT
npx @vscode/vsce publish
```

发布时 vsce 会：
1. 读取 `vscode/package.json` 的 `version`
2. 执行打包
3. 上传到 marketplace

发布成功后，通常 1–5 分钟内就能在市场搜到，直接在 VSCode 里安装。

---

## 五、发布新版本

每次改动后发布新版本：

1. 升级版本号（修改 `vscode/package.json` 的 `version`）
2. 更新 `vscode/CHANGELOG.md`（推荐）
3. 重新构建并本地验证（第三节）
4. 发布：
   ```bash
   npm run build:vscode
   cd vscode
   npx @vscode/vsce publish
   ```

也可以让 vsce 自动升版本号：

```bash
npx @vscode/vsce publish patch   # 0.18.0 -> 0.18.1
npx @vscode/vsce publish minor   # 0.18.1 -> 0.19.0
npx @vscode/vsce publish major   # 0.19.0 -> 1.0.0
```

---

## 六、常见问题

### vsce 报 `Missing publisher` / `A publisher must be specified`

package.json 里的 `publisher` 没填，或者该 publisher 还没在市场创建。
见第一节第 3 步。

### 报 `Personal Access Token failed` / 401

PAT 过期、scope 不对，或者组织选错。重新创建一个 PAT，确认勾选了
**Marketplace → Manage** scope，并选 `All accessible organizations`。

### 图标报错或不显示

marketplace 只接受 PNG/JPG，不接受 SVG。转成 128×128 以上的 PNG。

### 安装 .vsix 后功能异常

先看 VSCode 的 **Output** 面板（选 `Warpcode` 或 `Log (Extension Host)` 频道）和
**Developer Tools Console**（`Help → Toggle Developer Tools`）排查。
确认 `npm run build:vscode` 是最新的、`dist/` 已更新。

### `.vscodeignore` 的作用

打包时排除不需要的文件（源码、测试、sourcemap 等）。当前配置：
```
.vscode/**
src/**
test/**
docs/**
**/*.ts
dist/**/*.map
```
**不要**把 `dist/extension.js` 和 `dist/webview.js` 排除——那是扩展运行必需的 bundle。

### 想在 Gitee 上托管，市场支持吗？

支持。marketplace 不要求代码必须在 GitHub，`repository.url` 填可公开访问的地址即可。

---

## 七、相关文件

- `vscode/package.json` — 扩展清单（版本、命令、视图、publisher 等）
- `vscode/.vscodeignore` — 打包排除规则
- `vscode/media/` — 图标等资源
- `scripts/build-vscode.mjs` — esbuild 构建脚本
- `vscode/dist/` — 构建产物（extension.js / webview.js），打包进 vsix
