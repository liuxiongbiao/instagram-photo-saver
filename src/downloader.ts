// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 执行帖子读取、媒体落盘和失败项重试，并生成逐项下载清单。
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { Page, Response as PageResponse, Request } from "playwright-core";
import type { DownloadStage } from "./diagnostics.ts";
import { DownloadError, describeFailure } from "./diagnostics.ts";
import type { Media, PostLink } from "./media.ts";
import { isMediaUrl, postIsOpen } from "./media.ts";
import type { Album } from "./viewer.ts";
import { readAlbum } from "./viewer.ts";

// 一个结果条目对应原帖中的一个位置，缺图或中断时也保留这个位置。
export type DownloadItem = { position: number } & (
  | { status: "saved"; kind: Media["kind"]; filename: string }
  | { status: "failed"; kind: Media["kind"]; stage: DownloadStage; reason: string }
  | { status: "unverified" }
);

// 保存已识别位置及媒体指纹，供重读原帖时比较顺序和对应关系。
interface AlbumSnapshot {
  shortcode: string;
  // 固定首次保存时采用的本地日期。null 表示日期未知，旧版记录没有此字段。
  photoDate?: string | null;
  positions: { position: number; identity: string; kind?: Media["kind"] }[];
}

// 最终结果包含实际写盘的文件、其中的视频数量、失败位置与轮播完整性说明。
export interface DownloadResult {
  directory?: string;
  expectedTotal?: number;
  items: DownloadItem[];
  saved: string[];
  savedVideos: number;
  failures: { position: number; reason: string }[];
  incomplete?: string;
  recordError?: ReturnType<typeof describeFailure>;
  existing?: boolean;
  retryable?: boolean;
}

// 重试依据留在主进程。界面和保存记录只需要用户看得懂的逐项结果。
export type DownloadSession = DownloadResult & { archiveId?: string; snapshot?: AlbumSnapshot };
type Ledger = Omit<DownloadSession, "saved" | "savedVideos" | "failures">;

// 进度按已处理的帖子项目计算，失败项也会推进处理进度。
export interface DownloadProgress {
  processed: number;
  total: number;
  saved: number;
  failed: number;
}

// 用回调将进度和登录交互交给桌面或命令行入口处理。
export interface DownloadOptions {
  signal?: AbortSignal;
  retry?: DownloadSession;
  version?: string;
  onProgress?: (progress: DownloadProgress) => void;
  recoverAccess?: () => Promise<void>;
  timeZone?: string;
  requestImage?: (url: string) => Promise<{ bytes: Buffer; contentType: string | null }>;
  requestVideo?: (url: string) => Promise<Response>;
}

// 扩展名取自 HTTP 响应的媒体类型，保存的字节保持原样。
const imageExtensions = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/apng", "apng"],
  ["image/webp", "webp"],
  ["image/avif", "avif"],
  ["image/gif", "gif"],
]);

const videoExtensions = new Map([
  ["video/mp4", "mp4"],
  ["application/mp4", "mp4"],
  ["video/webm", "webm"],
  ["video/quicktime", "mov"],
  ["video/x-m4v", "m4v"],
]);

function extensionFor(
  extensions: Map<string, string>,
  contentType: string | null | undefined,
): string | undefined {
  return extensions.get(contentType?.split(";")[0].trim().toLowerCase() ?? "");
}

// 校验地址后优先复用浏览器已经取得的响应，减少对同一张照片的请求。
async function readImage(
  page: Page,
  url: string,
  cached?: PageResponse,
  requestImage?: DownloadOptions["requestImage"],
): Promise<{ bytes: Buffer; extension: string }> {
  if (!isMediaUrl(url)) throw new Error("页面没有提供可识别的 Instagram 图片地址。");

  if (requestImage) {
    const { bytes, contentType } = await requestImage(url);
    const extension = extensionFor(imageExtensions, contentType);
    if (!extension) throw new Error("图片服务返回了不支持的文件类型。");
    if (!bytes.length) throw new Error("图片文件为空。");
    return { bytes, extension };
  }

  const cachedExtension = extensionFor(imageExtensions, cached?.headers()["content-type"]);
  if (cached?.status() === 200 && cachedExtension) {
    const bytes = await cached.body().catch(() => undefined);
    if (bytes?.length) return { bytes, extension: cachedExtension };
  }

  // 内嵌列表中的图片可能尚未被浏览器加载，这里通过同一浏览器会话取得文件。
  const response = await page.request
    .get(url, {
      headers: { referer: "https://www.instagram.com/" },
      maxRedirects: 0,
      timeout: 15_000,
    })
    .catch(() => {
      throw new Error("图片连接失败或超时。");
    });
  try {
    if (response.status() !== 200) throw new Error(`图片服务返回 HTTP ${response.status()}。`);
    const extension = extensionFor(imageExtensions, response.headers()["content-type"]);
    if (!extension) throw new Error("图片服务返回了不支持的文件类型。");
    const bytes = await response.body();
    if (!bytes.length) throw new Error("图片文件为空。");
    return { bytes, extension };
  } finally {
    await response.dispose();
  }
}

// 视频使用页面提供的 CDN 地址，以流式传输避免将整段视频同时载入内存。
async function readVideo(
  url?: string,
  signal?: AbortSignal,
  requestVideo?: DownloadOptions["requestVideo"],
): Promise<{ bytes: Readable; extension: string }> {
  if (!url || !isMediaUrl(url)) throw new Error("页面未提供可直接保存的完整视频文件。");
  if (/\.(?:m3u8|mpd)$/i.test(new URL(url).pathname)) {
    throw new Error("页面只提供分段视频流，无法直接保存完整文件。");
  }
  const timeout = AbortSignal.timeout(120_000);
  const response = await (requestVideo
    ? requestVideo(url)
    : fetch(url, {
        headers: { referer: "https://www.instagram.com/" },
        redirect: "manual",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      })
  ).catch(() => {
    throw new Error("视频连接失败或超时。");
  });
  const extension = extensionFor(videoExtensions, response.headers.get("content-type"));
  if (response.status === 200 && extension && response.body) {
    return { bytes: Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), extension };
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 206) throw new Error("服务器只返回了部分视频数据，无法保存完整文件。");
  if (response.status !== 200) throw new Error(`视频服务返回 HTTP ${response.status}。`);
  throw new Error("服务器未返回支持的完整视频文件。");
}

// 重新下载同一帖时递增目录后缀，保留之前的媒体。
async function createPostDirectory(output: string, shortcode: string): Promise<string> {
  await mkdir(output, { recursive: true });
  for (let attempt = 1; ; attempt++) {
    const directory = join(output, `post-${shortcode}${attempt === 1 ? "" : `-${attempt}`}`);
    try {
      await mkdir(directory);
      return directory;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
}

function localPhotoDate(publishedAt: Album["publishedAt"], timeZone?: string): string | null {
  if (publishedAt === undefined) return null;
  if (typeof publishedAt === "string") return publishedAt;
  const date = new Date(publishedAt);
  if (timeZone) {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      })
        .formatToParts(date)
        .map(({ type, value }) => [type, value]),
    );
    return `${parts.year}-${parts.month}-${parts.day}`;
  }
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
}

// 老记录补存沿用原命名。新照片使用发布日期和原帖位置，动画图片也沿用此规则。
function mediaFilename(
  post: PostLink,
  kind: Media["kind"],
  position: number,
  extension: string,
  photoDate: string | null | undefined,
): string {
  const date = photoDate && /^(\d{4})-(\d{2})-(\d{2})$/.exec(photoDate);
  if (kind === "image" && (photoDate === null || date)) {
    const label = date ? `${Number(date[2])}月${Number(date[3])}日` : "日期未知";
    return `${label}-${position}.${extension}`;
  }
  return `${post.shortcode}_${String(position).padStart(2, "0")}.${extension}`;
}

async function fileDigest(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(path, { signal })) hash.update(bytes);
  return hash.digest("hex");
}

// 文件落盘与写入报告之间可能中断。重试只认可与本次媒体字节一致的旧文件。
async function sameLocalMedia(temporary: string, filename: string, signal?: AbortSignal): Promise<boolean> {
  const existing = await lstat(filename);
  if (!existing.isFile() || existing.size !== (await stat(temporary)).size) return false;
  const [left, right] = await Promise.all([fileDigest(temporary, signal), fileDigest(filename, signal)]);
  return left === right;
}

// 先写入同目录的临时文件。重试使用独占复制，保护用户后来放入的同名文件。
async function saveFile(
  filename: string,
  bytes: Buffer | string | Readable,
  signal?: AbortSignal,
  exclusive = false,
): Promise<void> {
  const temporary = `${filename}.${randomUUID()}.part`;
  try {
    if (bytes instanceof Readable) {
      try {
        await pipeline(bytes, createWriteStream(temporary, { flags: "wx" }), { signal });
      } catch (error) {
        if (error instanceof Error && "path" in error && error.path === temporary) throw error;
        throw new DownloadError("下载视频", "视频传输中断或超时。");
      }
      if (!(await stat(temporary)).size) throw new DownloadError("下载视频", "视频文件为空。");
    } else {
      await writeFile(temporary, bytes, { flag: "wx", signal });
    }
    signal?.throwIfAborted();
    if (exclusive) {
      try {
        await copyFile(temporary, filename, constants.COPYFILE_EXCL);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        if (!(await sameLocalMedia(temporary, filename, signal).catch(() => false))) throw error;
      }
    } else {
      await rename(temporary, filename);
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

// 从逐项结果汇总进度和最终文件列表，避免计数与实际文件状态不一致。
export function summarize(items: DownloadItem[]): Pick<DownloadResult, "saved" | "savedVideos" | "failures"> {
  const saved: string[] = [];
  const failures: DownloadResult["failures"] = [];
  let savedVideos = 0;
  for (const item of items) {
    if (item.status === "saved") {
      saved.push(item.filename);
      if (item.kind === "video") savedVideos++;
    }
    if (item.status === "failed") failures.push({ position: item.position, reason: item.reason });
  }
  return { saved, savedVideos, failures };
}

// 指纹只用于比较。写入输出记录时无需保留媒体 ID、资源路径或签名参数。
function identity(media: Media): string {
  // CDN 主机和签名参数会变化。优先使用媒体 ID，再用文件的资源路径核对。
  const path = media.url && isMediaUrl(media.url) ? new URL(media.url).pathname : "";
  const filePath = /\.(?:jpe?g|a?png|webp|avif|gif|mp4|m4v|webm|mov)$/i.test(path) ? path : undefined;
  const stable = media.id ? ["id", media.id] : filePath ? ["path", filePath] : undefined;
  return stable
    ? createHash("sha256")
        .update(JSON.stringify([media.kind, stable]))
        .digest("hex")
    : media.kind;
}

// 补图前先核对帖子、已知总数和原位置。只有核对通过后，才挑出上一次失败的那些位置。
function retryTargets(previous: DownloadSession, post: PostLink, album: Album): Album["items"] {
  const current = new Map(album.items.map(({ position, media }) => [position, identity(media)]));
  const previousPositions = previous.snapshot?.positions;
  const failed = new Set(previous.failures.map(({ position }) => position));
  // 旧清单可能把内嵌数组长度当成总数。每个旧位置都能重新核对时，仍可只补失败项。
  const compatibleLegacyTotal =
    album.expectedTotal === undefined &&
    previous.expectedTotal === album.items.length &&
    previousPositions?.length === album.items.length;
  if (
    previous.snapshot?.shortcode !== post.shortcode ||
    !previousPositions?.length ||
    !failed.size ||
    (previous.expectedTotal !== undefined &&
      previous.expectedTotal !== album.expectedTotal &&
      !compatibleLegacyTotal) ||
    previousPositions.some(({ position, identity: key }) => current.get(position) !== key) ||
    [...failed].some((position) => {
      const key = current.get(position);
      return !key || key === "image" || key === "video";
    })
  ) {
    throw new DownloadError("核对原帖", "无法核对原帖中的媒体位置。帖子可能已变化，请重新保存到新目录。");
  }
  return album.items.filter(({ position }) => failed.has(position));
}

// 保存记录用相对文件名，复制整个帖子目录后仍可以核对照片。
async function saveReport(directory: string, result: Ledger, post: PostLink, version?: string): Promise<void> {
  const record = {
    schemaVersion: 3,
    version,
    archiveId: result.archiveId,
    post: post.url,
    expectedTotal: result.expectedTotal ?? null,
    incomplete: result.incomplete,
    snapshot: result.snapshot,
    items: result.items.map((item) =>
      item.status === "saved" ? { ...item, filename: basename(item.filename) } : item,
    ),
  };
  await saveFile(join(directory, "download-report.json"), `${JSON.stringify(record, null, 2)}\n`);
}

// 打开目标帖。登录失败或跳转离开目标帖时返回空结果，交由外层决定是否请求用户处理。
async function openPost(page: Page, post: PostLink, responseMetadata: () => Promise<string[]>) {
  const response = await page.goto(post.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  const status = response?.status() ?? 0;
  if (status === 429) throw new Error("Instagram 暂时限制了访问，请稍后重试。");
  if (status >= 400 && status !== 401 && status !== 403) {
    throw new Error(`无法打开帖子，Instagram 返回 HTTP ${status}。`);
  }
  if (status === 401 || status === 403 || !postIsOpen(page.url(), post)) return;
  return await readAlbum(page, post, responseMetadata);
}

// 组织帖子读取、照片保存和进度回报，供桌面版与 CLI 共用。
export async function downloadPost(
  page: Page,
  post: PostLink,
  output: string,
  {
    onProgress,
    recoverAccess,
    signal,
    retry,
    version,
    timeZone,
    requestImage,
    requestVideo,
  }: DownloadOptions = {},
): Promise<DownloadSession> {
  // 重试从旧结果的副本开始。已有文件和上次记录的条目先保持原状。
  let result: Ledger = retry ? { ...retry, items: [...retry.items] } : { items: [] };
  let keepReport = false;
  // 复用页面已经下载的图片，也读取浏览器正常收到的同帖 JSON。
  const responses = new Map<string, PageResponse>();
  const metadata: Promise<string | undefined>[] = [];
  const rememberResponse = (request: Request) => {
    if (!requestImage && request.resourceType() === "image" && isMediaUrl(request.url())) {
      void request
        .response()
        .then((response) => {
          if (response) responses.set(request.url(), response);
        })
        .catch(() => undefined);
    }
    const url = URL.parse(request.url());
    if (
      url?.origin !== "https://www.instagram.com" ||
      !/^\/(?:api\/graphql|graphql\/query)\/?$/.test(url.pathname) ||
      !["xhr", "fetch"].includes(request.resourceType())
    )
      return;
    // 只保留有限的同站 JSON 响应供本次解析，保存记录中仍只写原帖地址。
    metadata.push(
      request
        .response()
        .then(async (response) => {
          const headers = response?.headers();
          const limit = 8 * 1024 * 1024;
          if (
            !response?.ok() ||
            !headers?.["content-type"]?.includes("application/json") ||
            Number(headers["content-length"] ?? 0) > limit
          )
            return;
          const text = await response.text();
          return text.length <= limit ? text : undefined;
        })
        .catch(() => undefined),
    );
    if (metadata.length > 24) metadata.shift();
  };
  const responseMetadata = async () =>
    (await Promise.all(metadata)).filter((text): text is string => Boolean(text));
  page.on("requestfinished", rememberResponse);

  try {
    signal?.throwIfAborted();
    let album = await openPost(page, post, responseMetadata);
    signal?.throwIfAborted();
    // 用户确认后重新请求原帖。首次返回 401 或 403 时，旧页面也可能保留原帖地址。
    if (!album && recoverAccess) {
      await recoverAccess();
      signal?.throwIfAborted();
      metadata.length = 0;
      album = await openPost(page, post, responseMetadata);
      signal?.throwIfAborted();
    }
    if (!album || !postIsOpen(page.url(), post)) {
      throw new Error(
        postIsOpen(page.url(), post)
          ? "帖子页面已打开，但没有识别到照片或视频。请确认浏览器窗口中的帖子内容已加载。"
          : "浏览器没有停在指定帖子。请确认链接仍可访问，如需登录请登录后重试。",
      );
    }

    let targets = album.items;
    if (retry) {
      // 新鲜的媒体地址用来补图，写入位置仍由原任务的结果目录决定。
      targets = retryTargets(retry, post, album);
      if (!result.directory || !(await stat(result.directory).catch(() => undefined))?.isDirectory()) {
        throw new DownloadError("写入本地", "原保存目录无法访问，请确认目录仍存在。");
      }
      result.expectedTotal = album.expectedTotal;
      result.incomplete = album.incomplete ?? result.incomplete;
    } else {
      // 先为已知位置标上待确认。实际读到并处理的媒体随后才能更新状态。
      const count = album.expectedTotal ?? album.items.at(-1)?.position ?? 0;
      result = {
        archiveId: randomBytes(32).toString("hex"),
        expectedTotal: album.expectedTotal,
        incomplete: album.incomplete,
        items: Array.from({ length: count }, (_, index) => ({ position: index + 1, status: "unverified" })),
        snapshot: {
          shortcode: post.shortcode,
          photoDate: localPhotoDate(album.publishedAt, timeZone),
          positions: album.items.map(({ position, media }) => ({
            position,
            identity: identity(media),
            kind: media.kind,
          })),
        },
      };
      signal?.throwIfAborted();
      result.directory = await createPostDirectory(output, post.shortcode).catch(() => {
        throw new DownloadError("写入本地", "无法创建帖子保存目录，请检查目录权限和可用空间。");
      });
    }

    keepReport = true;
    const directory = result.directory;
    // 硬退出前已经处理的位置也能在下一次启动时读到。最终写入会报告保存记录失败。
    const checkpoint = () => saveReport(directory, result, post, version).catch(() => undefined);
    await checkpoint();
    // 重试的进度总量只覆盖目标失败项，已保存数量仍反映该帖累计结果。
    const report = (processed: number) => {
      const { saved, failures } = summarize(result.items);
      onProgress?.({
        processed,
        total: targets.length,
        saved: saved.length,
        failed: failures.length,
      });
    };
    report(0);
    // 按原帖顺序处理媒体。单项失败会记录位置，后续项目继续保存。
    for (const [index, { position, media }] of targets.entries()) {
      signal?.throwIfAborted();
      let stage: DownloadStage = media.kind === "video" ? "下载视频" : "下载图片";
      try {
        const { bytes, extension } =
          media.kind === "video"
            ? await readVideo(media.url, signal, requestVideo)
            : await readImage(page, media.url, responses.get(media.url), requestImage);
        signal?.throwIfAborted();
        stage = "写入本地";
        const filename = join(
          directory,
          mediaFilename(post, media.kind, position, extension, result.snapshot?.photoDate),
        );
        await saveFile(filename, bytes, signal, Boolean(retry));
        result.items[position - 1] = { position, status: "saved", kind: media.kind, filename };
      } catch (error) {
        signal?.throwIfAborted();
        const issue =
          stage === "写入本地" && error instanceof Error && "code" in error && error.code === "EEXIST"
            ? { stage, reason: "目标文件已经存在，已保留该文件。" }
            : describeFailure(error, stage);
        result.items[position - 1] = { position, status: "failed", kind: media.kind, ...issue };
      }
      await checkpoint();
      report(index + 1);
    }
  } catch (error) {
    // 取消时将已经写入的文件交还给调用方，取消本身不计入失败项。
    if (!signal?.aborted) {
      if (error instanceof DownloadError) throw error;
      throw new DownloadError("读取帖子", describeFailure(error, "读取帖子").reason);
    }
  } finally {
    // 离开下载流程时释放本任务的请求监听。
    page.off("requestfinished", rememberResponse);
  }
  // 保存实际结束时的结果。记录写入失败时，已落盘照片仍会显示在界面上。
  if (keepReport && result.directory) {
    try {
      await saveReport(result.directory, result, post, version);
      result.recordError = undefined;
    } catch (error) {
      result.recordError = describeFailure(error, "保存记录");
    }
  }
  return { ...result, ...summarize(result.items) };
}
