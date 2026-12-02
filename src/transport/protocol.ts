import { TextDecoder } from "node:util";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ServiceError } from "../frames/contracts.js";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function json(res: ServerResponse, status: number, value: unknown): void {
  const data = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(data);
}

export function rejectMethod(res: ServerResponse, method: string): never {
  res.setHeader("Allow", method);
  throw new ServiceError(405, "method-not-allowed", "此路径不支持该方法");
}

export function decodePart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    throw new ServiceError(400, "invalid-path", "路径编码无效");
  }
}

export function queryParams(url: URL, allowed: readonly string[]): Map<string, string> {
  const matched = new Map<string, string>();
  for (const [name, value] of url.searchParams) {
    if (!allowed.includes(name) || matched.has(name)) {
      throw new ServiceError(400, "invalid-query", "未知或重复的查询参数", name);
    }
    matched.set(name, value);
  }
  return matched;
}

function requestMedia(req: IncomingMessage): void {
  const header = req.headers["content-type"] ?? "";
  const [media, ...options] = header.toLowerCase().split(";").map((item) => item.trim());
  const invalidOptions = options.length > 1 || options.some((item) =>
    item !== "charset=utf-8" && item !== 'charset="utf-8"');
  if (media !== "application/json" || invalidOptions) {
    throw new ServiceError(415, "unsupported-media", "请求体必须使用 UTF-8 JSON");
  }
  const encoding = req.headers["content-encoding"];
  if (encoding && encoding.toLowerCase().trim() !== "identity") {
    throw new ServiceError(415, "unsupported-encoding", "请求体不接受压缩编码");
  }
}

export async function readJson(
  req: IncomingMessage,
  res: ServerResponse,
  maximum: number,
): Promise<unknown> {
  requestMedia(req);
  if (Number(req.headers["content-length"] ?? 0) > maximum) {
    res.setHeader("Connection", "close");
    throw new ServiceError(413, "body-too-large", "请求体超过大小限制");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += data.length;
    if (total > maximum) {
      res.setHeader("Connection", "close");
      throw new ServiceError(413, "body-too-large", "请求体超过大小限制");
    }
    chunks.push(data);
  }
  try {
    return JSON.parse(decoder.decode(Buffer.concat(chunks, total))) as unknown;
  } catch {
    throw new ServiceError(400, "invalid-json", "请求体不是有效的 UTF-8 JSON");
  }
}

export function requestFailure(res: ServerResponse, error: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (error instanceof ServiceError) {
    json(res, error.status, { error: { code: error.code, message: error.message, field: error.field } });
    return;
  }
  if (error instanceof Error && "errcode" in error
    && typeof error.errcode === "number" && (error.errcode & 255) === 5) {
    res.setHeader("Retry-After", "1");
    json(res, 503, { error: { code: "ledger-busy", message: "账本繁忙，请使用原标识重试" } });
    return;
  }
  json(res, 500, { error: { code: "internal-error", message: "内部处理失败，请使用原标识重试" } });
  console.error("片迹服务处理失败", error);
}
