// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 管理网页下载任务的队列、可重试结果和服务端临时文件生命周期。
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import { imageTypes, videoTypes } from "../archive/export-format.mjs";
import { localFile, resumableSession } from "../archive/reports.ts";
import { DownloadError } from "../diagnostics.ts";
import type { DownloadOptions, DownloadProgress, DownloadSession } from "../downloader.ts";
import type { PostLink } from "../media.ts";

export type WebDownload = (
  post: PostLink,
  output: string,
  options: Pick<DownloadOptions, "onProgress" | "timeZone" | "retry"> & { signal: AbortSignal },
) => Promise<DownloadSession>;

interface StoredFile {
  path: string;
  name: string;
  type: string;
  size: number;
}

interface StoredMedia extends StoredFile {
  position: number;
  kind: "image" | "video";
}

interface Result {
  media: StoredMedia[];
  zip: StoredFile;
  failures: { position: number; reason?: string }[];
  unverified: number[];
  incomplete?: string;
  expectedTotal?: number;
  date?: string | null;
}

export interface Job {
  id: string;
  owner: string;
  post: PostLink;
  timeZone?: string;
  createdAt: number;
  status: "queued" | "running" | "ready" | "failed";
  progress?: DownloadProgress;
  result?: Result;
  retry?: DownloadSession;
  retries: number;
  error?: string;
  expiresAt?: number;
  readers: number;
  retiredZips?: string[];
}

export class JobError extends Error {}

export const publicAccessMessage = "暂时无法公开读取这个帖子。如需登录，可在 Windows 版中登录后继续。";

const retentionMs = 10 * 60_000;
const taskTimeoutMs = 90_000;
const packagingTimeoutMs = 30_000;
const maxRetainedJobs = 24;
const maxQueuedJobs = 3;
const maxRetries = 3;

// 仅展示下载器面向使用者的固定消息。文件系统异常可能包含服务器路径。
function mediaFailures(session: DownloadSession): Result["failures"] {
  const publicReason =
    /^(?:(?:图片|视频)(?:服务返回 HTTP \d{3}|连接失败或超时)|媒体超过网页下载大小上限|本次任务已达到媒体大小上限|页面未提供可直接保存的完整视频文件|页面只提供分段视频流，无法直接保存完整文件)。$/;
  return session.failures.map(({ position, reason }) => ({
    position,
    reason: publicReason.test(reason) ? reason : undefined,
  }));
}

// 发布已落盘且仍位于本任务目录的媒体，并按原帖位置打包。
async function gatherResult(folder: string, session: DownloadSession, signal: AbortSignal): Promise<Result> {
  const directory = session.directory && (await realpath(session.directory));
  if (!directory || dirname(directory) !== folder) throw new JobError("没有取得可保存的媒体。");
  const media: StoredMedia[] = [];
  for (const item of session.items) {
    if (item.status !== "saved") continue;
    const name = basename(item.filename);
    const type = (item.kind === "image" ? imageTypes : videoTypes)[extname(name).toLowerCase()];
    const info = await localFile(item.filename);
    if (!type || !info?.size || dirname(await realpath(item.filename)) !== directory) {
      throw new JobError("有媒体无法读取，请重新提交链接。");
    }
    media.push({ position: item.position, path: item.filename, name, type, size: info.size, kind: item.kind });
  }
  const failures = mediaFailures(session);
  if (!media.length) {
    const positions = failures.map(({ position }) => position);
    const reason = failures.find((item) => item.reason)?.reason ?? "";
    throw new JobError(
      positions.length ? `第 ${positions.join("、")} 项未能下载。${reason}` : "没有取得可保存的媒体。",
    );
  }

  const archive = new yazl.ZipFile();
  // yazl 返回的是 PassThrough，类型定义使用了较通用的 NodeJS.ReadableStream。
  const stream = archive.outputStream as Readable;
  archive.on("error", (error: Error) => stream.destroy(error));
  const path = join(folder, `${randomUUID()}.zip`);
  for (const file of media) archive.addFile(file.path, file.name, { compress: false });
  archive.end();
  try {
    await pipeline(stream, createWriteStream(path, { flags: "wx" }), { signal });
    const info = await localFile(path);
    if (!info?.size) throw new JobError("媒体 ZIP 创建失败，请重新提交链接。");
    return {
      media,
      zip: { path, name: "Instagram-媒体.zip", type: "application/zip", size: info.size },
      failures,
      unverified: session.items.filter(({ status }) => status === "unverified").map(({ position }) => position),
      incomplete: session.incomplete,
      expectedTotal: session.expectedTotal,
      date: session.snapshot?.photoDate,
    };
  } catch (error) {
    await rm(path, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function canRetry(job: Job): boolean {
  return Boolean(job.retry && job.retries < maxRetries && (job.status === "ready" || job.status === "failed"));
}

function visibleError(error: unknown): string {
  if (error instanceof JobError) return error.message;
  if (error instanceof DownloadError) {
    if (error.stage === "启动浏览器") return "媒体读取服务暂时不可用，请稍后再试。";
    if (error.stage === "核对原帖") return "原帖可能已改动，无法核对失败项的位置。请重新读取帖子。";
    if (/^无法打开帖子，Instagram 返回 HTTP \d{3}。$/.test(error.message)) return error.message;
    if (error.message === publicAccessMessage) return error.message;
    if (error.message === "Instagram 暂时限制了访问，请稍后重试。") return error.message;
  }
  return "暂时无法读取这个帖子。请确认链接可公开访问后再试。";
}

// 单进程试用版按顺序运行浏览器任务，限制排队数量并定期回收临时结果。
export async function createJobs(download: WebDownload, { ttl = retentionMs, timeout = taskTimeoutMs } = {}) {
  const temp = await realpath(tmpdir());
  const root = await realpath(await mkdtemp(join(temp, "ins-web-")));
  const jobs = new Map<string, Job>();
  const queue: Job[] = [];
  const shutdown = new AbortController();
  let active: Promise<void> | undefined;
  let pruning: Promise<void> | undefined;

  async function discard(path: string, parent: string): Promise<void> {
    const actual = await realpath(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!actual) return;
    if (dirname(actual) !== parent || actual !== path) throw new Error("Unexpected web task cleanup path");
    await rm(actual, { recursive: true, force: true, maxRetries: 2 });
  }

  async function prune(): Promise<void> {
    for (const job of jobs.values()) {
      if (job.expiresAt === undefined || job.expiresAt > Date.now() || job.readers) continue;
      try {
        await discard(join(root, job.id), root);
        jobs.delete(job.id);
      } catch {
        // 文件暂时占用时，下次清理再试。
      }
    }
  }

  const timer = setInterval(
    () => {
      pruning ??= prune().finally(() => {
        pruning = undefined;
      });
    },
    Math.min(ttl, 30_000),
  );
  timer.unref();

  // 补存会发布新的 ZIP。正在传输的旧版本保留到读者释放文件句柄。
  async function removeRetiredZips(job: Job): Promise<void> {
    if (job.readers || !job.retiredZips?.length) return;
    const retired = job.retiredZips.splice(0);
    await Promise.all(retired.map((path) => rm(path, { force: true }).catch(() => undefined)));
  }

  async function run(job: Job): Promise<void> {
    const folder = join(root, job.id);
    const previous = job.result;
    const previousRetry = job.retry;
    job.status = "running";
    const remaining = timeout - (Date.now() - job.createdAt);
    const deadline = AbortSignal.timeout(Math.max(0, remaining));
    const signal = AbortSignal.any([shutdown.signal, deadline]);
    try {
      if (remaining <= 0) throw new JobError("排队超时，请重新提交链接。");
      await mkdir(folder, { recursive: true });
      signal.throwIfAborted();
      const session = await download(job.post, folder, {
        signal,
        timeZone: job.timeZone,
        retry: job.retry,
        onProgress: (progress) => {
          job.progress = progress;
        },
      });
      const retry = resumableSession(session);
      job.retry = retry ?? (previous ? previousRetry : undefined);
      shutdown.signal.throwIfAborted();
      if (deadline.aborted && !session.saved.length) throw deadline.reason;

      // 读取超时仍可能返回已写完的文件。用独立的打包时限交付这些文件。
      const timedOut = deadline.aborted;
      const packaging = AbortSignal.any([shutdown.signal, AbortSignal.timeout(packagingTimeoutMs)]);
      job.result = await gatherResult(folder, session, packaging);
      job.retry = retry;
      if (timedOut && job.result.unverified.length) job.error = "读取超时，已保留完成项。";
      if (previous) {
        job.retiredZips ??= [];
        job.retiredZips.push(previous.zip.path);
        await removeRetiredZips(job);
      }
      job.status = "ready";
    } catch (error) {
      job.error = signal.aborted ? "读取超时或任务已结束，请重新提交链接。" : visibleError(error);
      if (!job.retry && !previous) await discard(folder, root).catch(() => undefined);
      job.status = previous ? "ready" : "failed";
    } finally {
      job.expiresAt = Date.now() + ttl;
    }
  }

  function next(): void {
    if (active || shutdown.signal.aborted) return;
    const job = queue.shift();
    if (job)
      active = run(job).finally(() => {
        active = undefined;
        next();
      });
  }

  function available(owner: string): boolean {
    return (
      !shutdown.signal.aborted &&
      queue.length < maxQueuedJobs &&
      ![...jobs.values()].some(
        (job) => job.owner === owner && (job.status === "running" || job.status === "queued"),
      )
    );
  }

  return {
    submit(post: PostLink, owner: string, timeZone?: string): Job | undefined {
      if (jobs.size >= maxRetainedJobs || !available(owner)) return;
      const job: Job = {
        id: randomUUID(),
        owner,
        post,
        timeZone,
        createdAt: Date.now(),
        status: "queued",
        readers: 0,
        retries: 0,
      };
      jobs.set(job.id, job);
      queue.push(job);
      next();
      return job;
    },
    retry(job: Job): boolean {
      if (!canRetry(job) || !available(job.owner)) return false;
      job.status = "queued";
      job.createdAt = Date.now();
      job.expiresAt = undefined;
      job.progress = undefined;
      job.error = undefined;
      job.retries++;
      queue.push(job);
      next();
      return true;
    },
    lookup(id: string, owner: string | undefined): Job | undefined {
      const job = jobs.get(id);
      if (job && job.owner === owner && (job.expiresAt === undefined || job.expiresAt > Date.now())) return job;
    },
    async releaseReader(job: Job): Promise<void> {
      job.readers--;
      await removeRetiredZips(job);
    },
    async close(): Promise<void> {
      shutdown.abort();
      clearInterval(timer);
      await Promise.all([active, pruning]);
      if (!basename(root).startsWith("ins-web-")) throw new Error("Unexpected web temp directory");
      await discard(root, temp);
    },
  };
}
