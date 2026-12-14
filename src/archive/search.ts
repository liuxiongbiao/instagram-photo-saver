// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 按链接、日期、标签和 OCR 文字筛选桌面素材记录。
import type { ArchiveEntry } from "./catalog.ts";
import { canonicalPostUrl } from "./export-format.mjs";
import { matchesText, searchTerms } from "./search-text.mjs";

// 界面的检索只用本地索引的明文字段，浏览器不需要读取保存记录或文件系统。
export function matchesArchive(entry: ArchiveEntry, query: string, date: string): boolean {
  return (
    (!date || entry.date.startsWith(date)) &&
    matchesText(
      searchTerms(query, canonicalPostUrl),
      [entry.title, entry.post, entry.date.slice(0, 10), ...entry.tags],
      entry.files.map((file) => file.text),
    )
  );
}
