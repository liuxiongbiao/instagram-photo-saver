// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 按链接、日期、标签和 OCR 文字筛选桌面素材记录。
import type { ArchiveEntry } from "./catalog.ts";

function normalize(value: string): string {
  // 中文识别有时会在相邻字符间插入空格，搜索时还原为连续文字。
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "");
}

// 界面的检索只用本地索引的明文字段，浏览器不需要读取保存记录或文件系统。
export function matchesArchive(entry: ArchiveEntry, query: string, date: string): boolean {
  const words = normalize(query)
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(
      (word) =>
        /^https:\/\/(?:(?:www|m)\.)?instagram\.com\/(?:[\w.]+\/)?(?:p|reels?)\/([\w-]+)\/?(?:[?#].*)?$/.exec(
          word,
        )?.[1] ?? word,
    );
  const content = normalize(
    [
      entry.title,
      entry.post,
      entry.date.slice(0, 10),
      ...entry.tags,
      ...entry.files.map((file) => file.text),
    ].join(" "),
  );
  return (!date || entry.date.startsWith(date)) && words.every((word) => content.includes(word));
}
