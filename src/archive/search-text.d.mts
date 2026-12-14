// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 声明共享素材搜索模块的输入字段和匹配结果。
export function searchTerms(query: string, canonicalPost: (value: unknown) => string | undefined): string[];
export function matchesText(
  terms: readonly string[],
  metadata: readonly (string | undefined)[],
  recognized: readonly (string | undefined)[],
): boolean;
