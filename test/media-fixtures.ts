// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 提供下载测试共用的媒体字节和合成页面夹具。
// 两帧 GIF 用于检查动图字节原样落盘。MP4 容器样本用于核对传输和扩展名。
export const animatedGif = Buffer.from(
  "47494638396101000100800000ff00000000ff21ff0b4e45545343415045322e300301000000" +
    "21f904000a0000002c000000000100010000020244010021f904000a0000002c00000000010001000002024c01003b",
  "hex",
);
export const videoBytes = Buffer.from(
  "00000018667479706d703432000000006d70343269736f6d0000000c6d64617401020304",
  "hex",
);
