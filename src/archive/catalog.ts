// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 汇总桌面本地归档、标签和待处理队列，为素材库与恢复入口提供数据。
import { readdir, readFile, realpath } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type { PendingQueue } from "../desktop/queue.ts";
import type { PostLink } from "../media.ts";
import { createOcrIndex } from "./ocr-index.ts";
import {
  canonicalPost,
  type MediaRecord,
  readRecord,
  recordObject,
  resumableSession,
  writeJson,
} from "./reports.ts";

export interface ArchiveEntry {
  id: string;
  title: string;
  post?: string;
  date: string;
  source: MediaRecord["source"];
  tags: string[];
  resumable: boolean;
  missing: number;
  files: { position: number; name: string; kind: "image" | "video"; text?: string }[];
}

export interface ArchiveOverview {
  entries: ArchiveEntry[];
  pending: number;
}

async function readJson(filename: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(filename, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

async function postFolders(root: string, shortcode?: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const prefix = shortcode ? `post-${shortcode}` : "post-";
  return entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        entry.name.startsWith(prefix) &&
        (!shortcode || entry.name === prefix || /^-\d+$/.test(entry.name.slice(prefix.length))),
    )
    .map((entry) => join(root, entry.name));
}

async function readFromRoot(root: string, shortcode?: string): Promise<MediaRecord[]> {
  const folders = await postFolders(root, shortcode);
  const records: MediaRecord[] = [];
  // 分批检查目录，防止有大量历史帖子时同时耗尽系统文件句柄。
  for (let offset = 0; offset < folders.length; offset += 24) {
    const batch = await Promise.all(folders.slice(offset, offset + 24).map(readRecord));
    records.push(...batch.filter((record): record is MediaRecord => Boolean(record)));
  }
  return records.sort(
    (a, b) => b.date.localeCompare(a.date) || b.folder.localeCompare(a.folder, undefined, { numeric: true }),
  );
}

export async function findPrevious(post: PostLink, directory: string) {
  const sessions = (await readFromRoot(directory, post.shortcode))
    .filter((record) => record.post === post.url)
    .map((record) => record.session);
  return sessions.find((session) => session.saved.length || resumableSession(session)) ?? sessions[0];
}

// 下载根目录、标签和待处理队列都位于应用数据目录，与浏览器资料无关。
export function createArchive(settings: string, defaults: string[]) {
  const rootsFile = join(settings, "archive-roots.json");
  const tagsFile = join(settings, "archive-tags.json");
  const pendingFile = join(settings, "pending-downloads.json");
  const imports = join(settings, "imported-media");
  const ocr = createOcrIndex(settings);
  let records = new Map<string, MediaRecord>();
  let changes = Promise.resolve();

  async function roots(): Promise<string[]> {
    const value = await readJson(rootsFile);
    const stored = Array.isArray(value)
      ? value.filter((root): root is string => typeof root === "string" && isAbsolute(root))
      : [];
    const paths = await Promise.all(
      [...new Set([...defaults, ...stored])].map((root) => realpath(root).catch(() => root)),
    );
    return [...new Set(paths)];
  }

  async function pending(): Promise<PendingQueue | undefined> {
    const value = recordObject(await readJson(pendingFile));
    if (typeof value?.directory !== "string" || !isAbsolute(value.directory) || !Array.isArray(value.links))
      return;
    const links = value.links.map(canonicalPost).filter((link): link is string => Boolean(link));
    if (links.length) return { directory: value.directory, links };
  }

  // 已展示的记录按本地 ID 访问。操作前重新读取报表，避免文件移动后打开错误路径。
  async function get(id: string): Promise<MediaRecord | undefined> {
    const known = records.get(id);
    const current = known && (await readRecord(known.folder));
    return current?.id === id ? current : undefined;
  }

  function updateFile(filename: string, update: (before: unknown) => unknown): Promise<void> {
    const operation = changes.then(async () => writeJson(filename, update(await readJson(filename))));
    changes = operation.catch(() => undefined);
    return operation;
  }

  return {
    imports,
    pending,
    get,
    async recognize(id: string, signal: AbortSignal) {
      const record = await get(id);
      if (!record) throw new Error("素材记录已移动，请刷新后再试。");
      return ocr.recognize(record, signal);
    },
    remember: (task: PendingQueue | null) => writeJson(pendingFile, task),
    addRoot(...added: string[]) {
      if (!added.every(isAbsolute)) throw new Error("请选择有效的保存目录。");
      return updateFile(rootsFile, (value) => [...new Set([...(Array.isArray(value) ? value : []), ...added])]);
    },
    setTags(id: string, input: string) {
      if (!records.has(id)) throw new Error("素材记录已刷新，请重新选择。");
      const tags = [
        ...new Set(
          input
            .split(/[,，\n]/)
            .map((tag) => tag.trim().slice(0, 40))
            .filter(Boolean),
        ),
      ].slice(0, 20);
      return updateFile(tagsFile, (value) => ({ ...recordObject(value), [id]: tags }));
    },
    async list(): Promise<ArchiveOverview> {
      const [folders, allTags, queue] = await Promise.all([roots(), readJson(tagsFile), pending()]);
      const loaded = (
        await Promise.all([...new Set([...folders, imports])].map((root) => readFromRoot(root)))
      ).flat();
      const tags = recordObject(allTags);
      const indexed = new Map<string, MediaRecord>();
      const entries: ArchiveEntry[] = [];
      for (const record of loaded.sort((a, b) => b.date.localeCompare(a.date))) {
        if (indexed.has(record.id)) continue;
        indexed.set(record.id, record);
        const recordTags = tags?.[record.id];
        const texts = await ocr.texts(record);
        entries.push({
          id: record.id,
          title: record.title,
          post: record.post,
          source: record.source,
          date: record.date,
          tags: Array.isArray(recordTags)
            ? recordTags.filter((tag): tag is string => typeof tag === "string")
            : [],
          resumable: record.source === "download" && Boolean(resumableSession(record.session)),
          missing: record.session.items.filter((item) => item.status !== "saved").length,
          files: record.session.items.flatMap((item) =>
            item.status === "saved"
              ? [
                  {
                    position: item.position,
                    name: basename(item.filename),
                    kind: item.kind,
                    ...(texts.has(item.position) ? { text: texts.get(item.position) } : {}),
                  },
                ]
              : [],
          ),
        });
      }
      records = indexed;
      return { entries, pending: queue?.links.length ?? 0 };
    },
  };
}
