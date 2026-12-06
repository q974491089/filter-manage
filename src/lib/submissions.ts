import { invoke } from "./ipc";
import { authLifecycle, authMarketRequest } from "./auth";
import { resolveGatewayUrl, sha256Hex, uploadToGateway } from "./gatewayUpload";

export { resolveGatewayUrl, sha256Hex, uploadToGateway };

// 接口基址随接口环境走（开发构建可在设置中切预发），见 lib/serverEnv.ts；
// 上传网关地址来自投稿令牌响应（gatewayUrl），天然跟随环境。

export type SubmissionStatus = "PENDING" | "APPROVED" | "REJECTED";

export interface MySubmission {
  id: string;
  title: string;
  status: SubmissionStatus;
  rejectReason: string;
  createdAt: string;
}

export interface SubmissionTokens {
  iccToken: string;
  expiresAt: string;
  gatewayUrl: string;
  maxIccBytes: number;
}

export interface CreateSubmissionPayload {
  contributorId: string;
  nickname: string;
  sha256: string;
  title: string;
  description: string;
  panel: string;
  tags: string[];
  previewScene: string;
  clientVersion: string;
}

export async function getContributorId(): Promise<string> {
  return invoke<string>("get_or_create_contributor_id");
}

export async function getSubmissionTokens(
  contributorId: string,
  nickname: string,
): Promise<SubmissionTokens> {
  const tokens = await authMarketRequest<SubmissionTokens>("POST", "/api/market/submissions/token", { contributorId, nickname });
  return {
    ...tokens,
    gatewayUrl: resolveGatewayUrl(tokens.gatewayUrl, import.meta.env.DEV),
  };
}

export async function createSubmission(payload: CreateSubmissionPayload) {
  const data = await authMarketRequest<{ item: unknown }>("POST", "/api/market/submissions", payload);
  return data.item;
}

export async function getMySubmissions(
  contributorId: string,
): Promise<MySubmission[]> {
  const path = authLifecycle.current()
    ? "/api/market/submissions"
    : `/api/market/submissions?contributorId=${encodeURIComponent(contributorId)}`;
  const data = await authMarketRequest<{ items: MySubmission[] }>("GET", path);
  return data.items;
}
