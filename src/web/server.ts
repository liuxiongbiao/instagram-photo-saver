// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 提供网页、离线识别资源和隔离的任务接口，并支持媒体分段读取。
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { extname } from "node:path";
import { pipeline } from "node:stream/promises";
import { parsePostLink } from "../media.ts";
import { createInstagramDownload } from "./browser.ts";
import type { Job, WebDownload } from "./jobs.ts";
import { canRetry, createJobs } from "./jobs.ts";

const cookieName = "ins_web_session";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const maxBody = 4 * 1024;
const javascript = "text/javascript; charset=utf-8";
const plainText = "text/plain; charset=utf-8";
const assets = [
  ["/", "./public/index.html", "text/html; charset=utf-8"],
  ["/styles.css", "./public/styles.css", "text/css; charset=utf-8"],
  ["/app.js", "./public/app.js", javascript],
  ["/library.js", "./public/library.js", javascript],
  ["/archive-storage.js", "./public/archive-storage.js", javascript],
  ["/offline-import.js", "./public/offline-import.js", javascript],
  ["/offline-ocr.js", "./public/offline-ocr.js", javascript],
  ["/ocr-worker.js", "./public/ocr-worker.js", javascript],
  ["/service-worker.js", "./public/service-worker.js", javascript],
  ["/archive-format.js", "../archive/export-format.mjs", javascript],
  ["/search-text.js", "../archive/search-text.mjs", javascript],
  ["/third-party-notices", "../../THIRD_PARTY_NOTICES", plainText],
  ["/licenses/fflate.txt", "../../node_modules/fflate/LICENSE", plainText],
  ["/licenses/tesseract.txt", "../../node_modules/tesseract.js/LICENSE.md", plainText],
  ["/licenses/tesseract-core.txt", "../../node_modules/tesseract.js-core/LICENSE", plainText],
  ["/vendor/fflate.js", "../../node_modules/fflate/esm/browser.js", javascript],
  ["/vendor/ocr/tesseract.js", "../../node_modules/tesseract.js/dist/tesseract.esm.min.js", javascript],
  ["/vendor/ocr/worker.js", "../../node_modules/tesseract.js/dist/worker.min.js", javascript],
  ["/vendor/ocr/core.js", "../../node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js", javascript],
  [
    "/vendor/ocr/lang/eng.traineddata.gz",
    "../../node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz",
    "application/gzip",
  ],
  [
    "/vendor/ocr/lang/chi_sim.traineddata.gz",
    "../../node_modules/@tesseract.js-data/chi_sim/4.0.0_best_int/chi_sim.traineddata.gz",
    "application/gzip",
  ],
] as const;

class RequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

function session(request: IncomingMessage): string | undefined {
  for (const field of request.headers.cookie?.split(";") ?? []) {
    const [name, value] = field.trim().split("=", 2);
    if (name === cookieName && uuid.test(value ?? "")) return value;
  }
}

function requireSameSite(request: IncomingMessage): void {
  const origin = request.headers.origin;
  if (
    request.headers["sec-fetch-site"] === "cross-site" ||
    (origin && URL.parse(origin)?.host !== request.headers.host)
  ) {
    throw new RequestError(403, "请在工具页面提交帖子链接。");
  }
}

async function postInput(request: IncomingMessage) {
  requireSameSite(request);
  if (request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new RequestError(415, "请提交 JSON 格式的帖子链接。");
  }
  if (Number(request.headers["content-length"] ?? 0) > maxBody) throw new RequestError(413, "提交的链接过长。");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(part);
    size += bytes.length;
    if (size > maxBody) throw new RequestError(413, "提交的链接过长。");
    chunks.push(bytes);
  }
  let value: { url?: unknown; timeZone?: unknown } | null;
  let post: ReturnType<typeof parsePostLink>;
  try {
    value = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
    if (typeof value?.url !== "string") throw new Error("A link is required");
    post = parsePostLink(value.url);
  } catch {
    throw new RequestError(400, "请粘贴 Instagram 帖子或 Reel 的 HTTPS 链接。");
  }
  const timeZone = value?.timeZone;
  if (timeZone === undefined) return { post };
  if (typeof timeZone !== "string" || timeZone.length > 80) throw new RequestError(400, "无法识别浏览器时区。");
  try {
    new Intl.DateTimeFormat("en", { timeZone });
  } catch {
    throw new RequestError(400, "无法识别浏览器时区。");
  }
  return { post, timeZone };
}

// 任务接口只返回浏览器可访问的资源地址和文件名，媒体临时路径留在服务端。
function jobStatus(job: Job) {
  const base = `/api/jobs/${job.id}`;
  const result = job.status === "ready" ? job.result : undefined;
  const media = result?.media.map(({ name, kind, position, size, type }) => ({
    name,
    kind,
    position,
    size,
    type,
    url: `${base}/media/${position}`,
  }));
  return {
    status: job.status,
    progress: job.progress,
    error: job.error,
    expiresAt: job.expiresAt,
    canRetry: canRetry(job),
    result: result && {
      media,
      zip: `${base}/download`,
      failures: result.failures,
      unverified: result.unverified,
      incomplete: result.incomplete,
      expectedTotal: result.expectedTotal,
      date: result.date,
    },
  };
}

function attachment(name: string): string {
  const fallback = `instagram-media${extname(name)}`;
  // 浏览器支持 filename* 时使用中文保存名，旧客户端仍有可用的 ASCII 名称。
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

// 视频播放器通过单一字节范围跳转。拒绝越界和多区间请求。
function byteRange(value: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start < size && start <= end)
    return { start, end };
}

export async function createPhotoWebServer({
  download = createInstagramDownload(),
  secureCookies = false,
  ttl,
  timeout,
}: {
  download?: WebDownload;
  secureCookies?: boolean;
  ttl?: number;
  timeout?: number;
} = {}) {
  const pages = new Map(
    await Promise.all(
      assets.map(
        async ([path, filename, type]) =>
          [path as string, { bytes: await readFile(new URL(filename, import.meta.url)), type }] as const,
      ),
    ),
  );
  const jobs = await createJobs(download, { ttl, timeout });

  function cookie(response: ServerResponse): string {
    const id = randomUUID();
    response.setHeader(
      "Set-Cookie",
      `${cookieName}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400${secureCookies ? "; Secure" : ""}`,
    );
    return id;
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = URL.parse(request.url ?? "", "http://local");
    const pathname = url?.pathname ?? "";
    const owner = session(request);
    if (request.method === "GET" || request.method === "HEAD") {
      if (pathname === "/healthz") return sendJson(response, 200, { ok: true });
      const page = pages.get(pathname);
      if (page) {
        if (pathname === "/" && !owner) cookie(response);
        response.writeHead(200, { "Content-Type": page.type, "Content-Length": page.bytes.length });
        response.end(request.method === "HEAD" ? undefined : page.bytes);
        return;
      }
    }

    if (request.method === "POST" && pathname === "/api/jobs") {
      const { post, timeZone } = await postInput(request);
      const job = jobs.submit(post, owner ?? cookie(response), timeZone);
      if (!job) {
        response.setHeader("Retry-After", "10");
        throw new RequestError(429, "已有任务正在处理或服务暂时繁忙，请稍后再试。");
      }
      response.setHeader("Location", `/api/jobs/${job.id}`);
      return sendJson(response, 202, { id: job.id, status: job.status });
    }

    if (request.method === "POST") {
      const retry = /^\/api\/jobs\/([^/]+)\/retry$/.exec(pathname);
      if (retry) {
        requireSameSite(request);
        request.resume();
        const job = uuid.test(retry[1]) && jobs.lookup(retry[1], owner);
        if (!job) throw new RequestError(404, "找不到这个任务，结果可能已过期。");
        if (!canRetry(job)) throw new RequestError(409, "该任务没有可核对的失败项，或已达到重试次数上限。");
        if (!jobs.retry(job)) throw new RequestError(429, "已有任务正在处理或服务暂时繁忙，请稍后再试。");
        return sendJson(response, 202, { status: job.status });
      }
    }

    if (request.method === "GET" || request.method === "HEAD") {
      const match = /^\/api\/jobs\/([^/]+)(?:\/(download|media\/(\d{1,4})))?$/.exec(pathname);
      const job = match && uuid.test(match[1]) && jobs.lookup(match[1], owner);
      if (job && match) {
        if (!match[2]) return sendJson(response, 200, jobStatus(job));
        const zip = match[2] === "download";
        const result = job.result;
        const file = zip ? result?.zip : result?.media.find(({ position }) => position === Number(match[3]));
        if (file) {
          const header = request.headers.range;
          const range = header && byteRange(header, file.size);
          if (header && !range) {
            response.writeHead(416, { "Content-Range": `bytes */${file.size}` });
            response.end();
            return;
          }
          job.readers++;
          try {
            response.writeHead(range ? 206 : 200, {
              "Content-Type": file.type,
              "Accept-Ranges": "bytes",
              "Content-Length": range ? range.end - range.start + 1 : file.size,
              ...(range ? { "Content-Range": `bytes ${range.start}-${range.end}/${file.size}` } : {}),
              ...(zip || url?.searchParams.has("download")
                ? { "Content-Disposition": attachment(file.name) }
                : {}),
            });
            if (request.method === "HEAD") response.end();
            else await pipeline(createReadStream(file.path, range || undefined), response);
          } finally {
            await jobs.releaseReader(job);
          }
          return;
        }
      }
    }
    throw new RequestError(404, "找不到这个页面或任务，结果可能已过期。");
  }

  const server = createServer(
    { requestTimeout: 15_000, connectionsCheckingInterval: 1_000 },
    (request, response) => {
      response.setHeader("Cache-Control", "no-store");
      response.setHeader("X-Content-Type-Options", "nosniff");
      response.setHeader("Referrer-Policy", "no-referrer");
      response.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; worker-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
      );
      void handle(request, response).catch((error: unknown) => {
        request.resume();
        if (response.headersSent) {
          if (!response.writableEnded) response.destroy();
          return;
        }
        const known = error instanceof RequestError;
        sendJson(response, known ? error.status : 500, {
          error: known ? error.message : "操作失败，请稍后重试。",
        });
      });
    },
  );
  server.headersTimeout = 10_000;
  server.setTimeout(30_000, (socket) => socket.destroy());
  let closing: Promise<void> | undefined;
  return {
    server,
    close: () =>
      (closing ??= (async () => {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        server.closeAllConnections();
        await closed;
        await jobs.close();
      })()),
  };
}
