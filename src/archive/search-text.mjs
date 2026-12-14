// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 统一桌面和网页素材库的查询分词及索引字段匹配。
function normalize(value) {
  return value.normalize("NFKC").toLowerCase();
}

export function searchTerms(query, canonicalPost) {
  return query
    .normalize("NFKC")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => {
      const post = canonicalPost(term);
      return normalize(post ? post.split("/").at(-2) : term);
    });
}

export function matchesText(terms, metadata, recognized) {
  if (!terms.length) return true;
  const fields = [
    ...metadata.filter(Boolean).map(normalize),
    // 只修正 OCR 可能插入的汉字间空格，查询词和独立标签仍保留边界。
    ...recognized
      .filter(Boolean)
      .map((text) => normalize(text).replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "")),
  ];
  return terms.every((term) => fields.some((field) => field.includes(term)));
}
