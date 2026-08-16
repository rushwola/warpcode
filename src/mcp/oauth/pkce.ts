/**
 * OAuth 2.1 PKCE（RFC 7636）原语。
 *
 * PKCE 防止本机回调被恶意程序截获 authorization code：
 * - client 先生成一个高熵 code_verifier，从不在 URL 上明文传输；
 * - 只传 code_challenge = BASE64URL(SHA256(verifier))；
 * - token 交换时才回传 verifier，授权服务器比对哈希一致才发 token。
 *
 * 即使有别的本地进程抢在我们之前读到了回调 URL 里的 code，没有 verifier 也换不到 token。
 */
import { createHash, randomBytes } from "node:crypto";

/** code_verifier 的合法字符集（RFC 7636 §4.1 unreserved 字符）。 */
const VERIFIER_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";

/** 生成 64 字符的高熵 code_verifier（约 256 位熵）。 */
export function generateCodeVerifier(): string {
  const bytes = randomBytes(64);
  let out = "";
  for (let i = 0; i < 64; i++) {
    out += VERIFIER_ALPHABET[bytes[i] % VERIFIER_ALPHABET.length];
  }
  return out;
}

/** 计算 S256 code_challenge：BASE64URL(SHA256(verifier))，无填充。 */
export function generateCodeChallenge(verifier: string): string {
  const digest = createHash("sha256").update(verifier, "ascii").digest();
  return digest.toString("base64url");
}

/** 生成一个随机 state 参数，用于防 CSRF（回调时必须原样回带比对）。 */
export function generateState(): string {
  return randomBytes(16).toString("base64url");
}
