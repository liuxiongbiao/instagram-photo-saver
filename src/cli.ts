// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 解析命令行参数，在终端指导登录并输出单帖下载结果。
import { join, resolve } from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline/promises";
import { applicationDataDirectory } from "./app-paths.ts";
import { runBrowserDownload } from "./browser.ts";
import { parsePostLink } from "./media.ts";

// 命令行入口负责接收链接并打印结果，下载过程与桌面版共用。
async function main() {
  const [input, output, extra] = process.argv.slice(2);
  if (input === "--help" || input === "-h" || extra !== undefined) {
    console.log('npm.cmd run cli\n或者 npm.cmd run cli -- "帖子链接" "可选的保存目录"');
    return;
  }

  // 链接可从命令参数传入，也可在终端中粘贴。命令行默认使用开发版的照片目录。
  const terminal = createInterface({ input: stdin, output: stdout });
  try {
    const pasted = input ?? (await terminal.question("粘贴 Instagram 帖子链接，按 Enter 开始\n> "));
    const post = parsePostLink(pasted);
    const data = applicationDataDirectory(true);
    const directory = output ? resolve(output) : join(data, "photos");
    console.log("正在打开帖子并读取照片和视频。首次使用时浏览器可能需要你登录。");

    // 只有交互式终端能等待用户确认登录，自动化调用会直接收到失败结果。
    const recoverAccess = stdin.isTTY
      ? async () => {
          await terminal.question(
            "程序尚未识别到帖子媒体。请在浏览器中检查帖子是否已加载，需要时完成登录，再按 Enter 重试。\n> ",
          );
        }
      : undefined;
    const result = await runBrowserDownload(join(data, "browser"), post, directory, {
      recoverAccess,
    });

    // 输出已保存数量和失败明细，部分失败或缺图也会设置非零退出码。
    console.log(`已保存 ${result.saved.length - result.savedVideos} 张照片、${result.savedVideos} 个视频。`);
    if (result.directory) console.log(`保存位置 ${result.directory}`);
    if (result.incomplete) console.error(`轮播可能不完整。${result.incomplete}`);
    for (const failure of result.failures) console.error(`第 ${failure.position} 项失败。${failure.reason}`);
    if (result.incomplete || result.failures.length || !result.saved.length) process.exitCode = 1;
  } finally {
    terminal.close();
  }
}

// 将启动或访问错误转成终端消息和退出状态。
await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "运行失败。");
  process.exitCode = 1;
});
