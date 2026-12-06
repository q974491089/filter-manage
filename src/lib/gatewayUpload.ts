import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/**
 * 解析内容寻址上传网关基址：
 * - Vite 开发模式（origin 为 localhost:5173）直连 Worker 会触发 CORS 预检拦截，
 *   改用空串走 Vite 代理的同源 `/v1/*`；
 * - 打包后 origin 为 tauri.localhost（已在 Worker 白名单内），直接使用绝对地址。
 */
export function resolveGatewayUrl(rawUrl: string, isDev = import.meta.env.DEV): string {
  if (isDev) return "";
  return rawUrl.trim().replace(/\/+$/, "");
}

export async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  // 纯 JS 实现，避免依赖 WebView 的 secure context / crypto.subtle
  return bytesToHex(sha256(new Uint8Array(buffer)));
}

export function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function uploadToGateway(
  url: string,
  token: string,
  sha256Digest: string,
  buffer: ArrayBuffer,
  contentType: string,
): Promise<{ key: string; duplicate: boolean }> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": contentType,
      "X-Content-SHA256": sha256Digest,
    },
    body: buffer,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(
      data?.error ? `上传失败：${data.error}` : `上传失败（HTTP ${res.status}）`,
    );
  }
  return { key: String(data?.key ?? ""), duplicate: Boolean(data?.duplicate) };
}
