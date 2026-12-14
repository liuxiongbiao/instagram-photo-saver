// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 执行单帖桌面任务，协调登录、取消和按失败位置重试。
import { isAbsolute } from "node:path";
import { describeFailure } from "../diagnostics.ts";
import type { DownloadOptions, DownloadResult, DownloadSession } from "../downloader.ts";
import type { PostLink } from "../media.ts";
import { parsePostLink } from "../media.ts";
import type { JobUpdate } from "./protocol.ts";

// 保存当前任务的中止信号，以及等待用户登录时才存在的继续回调。
interface RunningJob {
  abort: AbortController;
  retry?: DownloadSession;
  resume?: () => void;
}

// 注入实际的下载函数，让任务状态逻辑可以脱离浏览器进行测试。
export type Download = (post: PostLink, directory: string, options: DownloadOptions) => Promise<DownloadSession>;

// 轮播比对用的指纹留在主进程，界面只接收进度和可显示的下载结果。
function resultForWindow({
  snapshot: _snapshot,
  archiveId: _archiveId,
  ...result
}: DownloadSession): DownloadResult {
  return result;
}

// 负责单帖任务的生命周期，供队列按条目复用。队列调度放在 queue.ts。
export function createDownloadJob(download: Download, publish: (update: JobUpdate) => void) {
  let current: RunningJob | undefined;
  let pending = Promise.resolve();
  let closing = false;
  let latest: { post: PostLink; directory: string; session: DownloadSession } | undefined;

  // 用一个 Promise 暂停当前任务，直到用户点击继续或应用发出中止信号。
  function waitForAccess(job: RunningJob): Promise<void> {
    const { signal } = job.abort;
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const abort = () => {
        job.resume = undefined;
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      job.resume = () => {
        signal.removeEventListener("abort", abort);
        job.resume = undefined;
        publish({ phase: "reading", retrying: Boolean(job.retry) });
        resolve();
      };
      publish({ phase: "access" });
    });
  }

  // 转发下载进度，浏览器收尾后再公布结果。应用退出时无需发送界面更新。
  async function run(job: RunningJob, post: PostLink, directory: string): Promise<void> {
    let session = job.retry;
    let error: ReturnType<typeof describeFailure> | undefined;
    try {
      job.abort.signal.throwIfAborted();
      session = await download(post, directory, {
        signal: job.abort.signal,
        retry: job.retry,
        onProgress: (progress) => {
          if (!job.abort.signal.aborted) publish({ phase: "saving", progress });
        },
        recoverAccess: () => waitForAccess(job),
      });
    } catch (cause) {
      error = describeFailure(cause, "读取帖子");
    } finally {
      current = undefined;
    }
    // 重试失败时仍保留上次结果，让用户能回到原目录或再次尝试。
    if (closing) return;
    if (session) latest = { post, directory, session };
    const result = session && resultForWindow(session);
    if (job.abort.signal.aborted) {
      publish({ phase: "cancelled", result });
    } else if (error) {
      publish({ phase: "error", stage: error.stage, message: error.reason, result });
    } else if (result) {
      publish({ phase: "result", result });
    }
  }

  // 同步登记单帖任务，再在微任务中开始下载，让界面先收到读取状态。
  function enqueue(post: PostLink, directory: string, retry?: DownloadSession): boolean {
    const job: RunningJob = { abort: new AbortController(), retry };
    current = job;
    pending = Promise.resolve().then(() => run(job, post, directory));
    publish({ phase: "reading", retrying: Boolean(retry) });
    return true;
  }

  return {
    // 由主进程恢复已经核对过的本地记录，保留原来的保存目录。
    restore(post: PostLink, directory: string, session: DownloadSession): void {
      latest = { post, directory, session };
    },
    // 先验证链接和保存位置，再登记任务并启动下载。重复提交返回 false。
    start(link: string, directory: string): boolean {
      if (current || closing) return false;
      const post = parsePostLink(link);
      if (!isAbsolute(directory)) throw new Error("请选择有效的保存目录。");

      latest = undefined;
      return enqueue(post, directory);
    },
    // 用这个条目的最近一次结果开始重试，保留原帖及原目录。
    retry(): boolean {
      if (current || closing || !latest?.session.snapshot || !latest.session.failures.length) return false;
      return enqueue(latest.post, latest.directory, latest.session);
    },
    // 继续当前正在等待登录的任务。
    resume(): void {
      current?.resume?.();
    },
    // 先通知浏览器及等待中的任务中止，真正结束后由 run 发布取消结果。
    cancel(): void {
      if (!current || current.abort.signal.aborted) return;
      current.abort.abort();
      publish({ phase: "cancelling" });
    },
    wait(): Promise<void> {
      return pending;
    },
    // 退出时发出中止信号，并等待下载函数释放浏览器。
    async close(): Promise<void> {
      closing = true;
      current?.abort.abort();
      await pending;
    },
  };
}
