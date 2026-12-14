// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 将桌面链接逐条提交给下载任务，记录每条结果与恢复位置。
import { isAbsolute } from "node:path";
import { resumableSession } from "../archive/reports.ts";
import type { DownloadResult, DownloadSession } from "../downloader.ts";
import type { PostLink } from "../media.ts";
import { parsePostLink } from "../media.ts";
import { createDownloadJob, type Download } from "./job.ts";
import type { DesktopUpdate, JobUpdate } from "./protocol.ts";

// 每一行对应一个任务实例，结果和重试依据跟随队列位置，即使同一链接提交两次也独立处理。
interface Entry {
  index: number;
  link: string;
  job: ReturnType<typeof createDownloadJob>;
  result?: DownloadResult;
}

// 列表只显示标准帖子短码或校验结果，用户粘贴的查询参数无需出现在任务标签上。
function postLabel(link: string): string {
  try {
    return parsePostLink(link).shortcode;
  } catch {
    return "无效链接";
  }
}

// 每条帖子各自保留下载任务及重试依据。前一条释放浏览器后才开始下一条。
export interface PendingQueue {
  links: string[];
  directory: string;
}

interface QueueOptions {
  previous?: (post: PostLink, directory: string) => Promise<DownloadSession | undefined>;
  remember?: (task: PendingQueue | null) => Promise<void>;
}

export function createDownloadQueue(
  download: Download,
  publish: (update: DesktopUpdate) => void,
  options: QueueOptions = {},
) {
  let entries: Entry[] = [];
  let active: Entry | undefined;
  let pending = Promise.resolve();
  let busy = false;
  let batch = false;
  let stopping = false;
  let closing = false;

  // 详情增量发送给窗口。主进程留存各帖最近一次结果，供之后打开目录或重试使用。
  function updateEntry(entry: Entry, update: JobUpdate): void {
    if ("result" in update && update.result) entry.result = update.result;
    if (!closing) publish({ phase: "entry", index: entry.index, update });
  }

  // 将单帖任务发布的事件与这条队列项绑定。
  function newEntry(link: string, index: number): Entry {
    const job = createDownloadJob(download, (update) => updateEntry(entry, update));
    const entry = { index, link, job };
    return entry;
  }

  // 在异步任务开始前锁定提交入口，所有队列或重试结束时再统一通知界面解锁。
  function begin(work: () => Promise<void>, isBatch = false): void {
    busy = true;
    stopping = false;
    batch = isBatch;
    pending = Promise.resolve()
      .then(work)
      .catch((error: unknown) => {
        const entry = active ?? entries[0];
        if (entry)
          updateEntry(entry, {
            phase: "error",
            stage: "保存记录",
            message: error instanceof Error ? error.message : "无法保存待处理队列。",
          });
      })
      .finally(() => {
        active = undefined;
        busy = false;
        batch = false;
        if (!closing) publish({ phase: "idle" });
      });
  }

  // 按输入顺序等待每条任务收尾。单条校验失败只更新这一行，循环继续处理后续条目。
  async function runEntries(directory: string, fresh: boolean, recover: boolean): Promise<void> {
    // 只记录标准链接。故障退出后可以重放，其间已完成的帖子会由历史结果去重。
    const links = entries.flatMap(({ link }) => {
      try {
        return [parsePostLink(link).url];
      } catch {
        return [];
      }
    });
    if (links.length) await options.remember?.({ directory, links });
    for (const entry of entries) {
      if (closing) break;
      if (stopping) {
        // 取消整批后，尚未开始的条目只更新状态，无需为它们启动浏览器。
        updateEntry(entry, { phase: "cancelled" });
        continue;
      }
      active = entry;
      try {
        const post = parsePostLink(entry.link);
        const previous = fresh ? undefined : await options.previous?.(post, directory);
        if (closing) break;
        if (stopping) {
          updateEntry(entry, { phase: "cancelled" });
          continue;
        }
        const retry = previous && resumableSession(previous);
        // 全部失败且没有可核对的位置时，重新读取原帖。已有文件仍由历史结果去重。
        if (previous && (previous.saved.length || retry)) {
          const { snapshot: _snapshot, archiveId: _archiveId, ...result } = retry ?? previous;
          entry.job.restore(post, directory, retry ?? previous);
          if (recover && retry) entry.job.retry();
          else
            updateEntry(entry, {
              phase: "result",
              result: { ...result, existing: true, retryable: Boolean(retry) },
            });
        } else {
          entry.job.start(entry.link, directory);
        }
        await entry.job.wait();
      } catch (error) {
        updateEntry(entry, {
          phase: "error",
          stage: "链接校验",
          message: error instanceof Error ? error.message : "无法提交该帖。",
        });
      } finally {
        active = undefined;
      }
    }
    if (!closing && !stopping && links.length) await options.remember?.(null);
  }

  return {
    // 保留单条非法链接的即时错误。多条输入里的非法链接由各自的队列条目报错。
    start(input: string, directory: string, fresh = false, recover = false): boolean {
      if (busy || closing) return false;
      const links = input
        .split(/\r?\n/)
        .map((link) => link.trim())
        .filter(Boolean);
      if (links.length <= 1) parsePostLink(links[0] ?? "");
      if (!isAbsolute(directory)) throw new Error("请选择有效的保存目录。");
      entries = links.map(newEntry);
      begin(() => runEntries(directory, fresh, recover), links.length > 1);
      publish({ phase: "submission", labels: links.map(postLabel) });
      return true;
    },
    retryRecord(post: PostLink, directory: string, previous: DownloadSession): boolean {
      if (busy || closing) return false;
      const session = resumableSession(previous);
      if (!session) return false;
      const entry = newEntry(post.url, 0);
      entry.job.restore(post, directory, session);
      entries = [entry];
      begin(async () => {
        if (stopping || closing) return;
        active = entry;
        if (entry.job.retry()) await entry.job.wait();
      });
      publish({ phase: "submission", labels: [post.shortcode] });
      return true;
    },
    // 重试选中的历史条目，继续使用该条目的单帖任务和原保存目录。
    retry(index: number): boolean {
      const entry = entries[index];
      if (busy || closing || !entry?.result?.failures.length) return false;
      begin(async () => {
        if (stopping) return;
        active = entry;
        if (entry.job.retry()) await entry.job.wait();
      });
      publish({ phase: "retrying", index });
      return true;
    },
    // 登录确认只属于当前正在运行的任务。
    resume(): void {
      if (!stopping) active?.job.resume();
    },
    // 跳过只中止当前条目，循环会在浏览器收尾后处理下一条。
    skip(): void {
      if (batch && !stopping) active?.job.cancel();
    },
    // 先禁止后续条目启动，再中止当前这一条。
    cancel(): void {
      if (!busy) return;
      stopping = true;
      active?.job.cancel();
    },
    // 窗口只传条目编号，实际目录由主进程从下载结果中查找。
    resultDirectory(index: number): string | undefined {
      return entries[index]?.result?.directory;
    },
    wait(): Promise<void> {
      return pending;
    },
    // 退出时压住队列后续操作，并等当前任务和外层调度一起结束。
    async close(): Promise<void> {
      closing = true;
      stopping = true;
      await active?.job.close();
      await pending;
    },
  };
}
