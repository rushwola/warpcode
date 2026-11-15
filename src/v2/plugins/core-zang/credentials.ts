/**
 * credentials 脏腑：API key 查找链。
 *
 * 查找顺序：① 环境变量 WARPCODE_API_KEY_<ID 大写>（CI / 临时覆盖通道）；
 * ② auth.json（经 v1 的 config/auth/store 读取，白名单内）。
 *
 * 注意 C2：v1 的 authFilePath() 在 src/config/paths.ts，不在 v2 白名单
 * （白名单只放 config/auth/ 子树），因此默认路径在这里用 os.homedir() 自拼；
 * 测试经工厂参数注入临时 auth 文件路径。
 */
import { homedir } from "node:os";
import { join } from "node:path";

import { getApiKey } from "../../../config/auth/store.js";
import type { ServiceFactory } from "../../kernel/index.js";

export interface CredentialsZang {
  /** 取某 provider 的 api_key；两源皆空时返回 undefined（调用方决定占位还是报错）。 */
  getApiKey(providerId: string): string | undefined;
}

export interface CredentialsZangOptions {
  /** 测试注入的 auth.json 路径；缺省走 ~/.warpcode/auth.json。 */
  authFilePath?: string;
}

export function createCredentialsZang(
  options: CredentialsZangOptions = {},
): ServiceFactory<CredentialsZang> {
  const authPath = options.authFilePath ?? join(homedir(), ".warpcode", "auth.json");

  return () => ({
    getApiKey(providerId) {
      // 环境变量名规则与 v1 config/auth/resolve.ts 对齐：大写且非字母数字转下划线。
      const envName = `WARPCODE_API_KEY_${providerId
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "_")}`;
      const fromEnv = process.env[envName];
      if (fromEnv && fromEnv.trim() !== "") return fromEnv;

      // v1 store：文件缺失安全返回 undefined；权限过宽/损坏会 loud fail（符合预期）。
      return getApiKey(providerId, authPath);
    },
  });
}
