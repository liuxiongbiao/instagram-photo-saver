// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 定义 Windows 发行目录、运行依赖、OCR 语言包和许可证的装配规则。
import { copyFile, cp, mkdir, readFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

// 定义便携版目录布局和要随发行版附带的项目许可文件。
export const executableName = "Instagram Photo Saver.exe";
export const windowsDirectory = "Instagram-Photo-Saver-win32-x64";
export const noticeFiles = ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES"] as const;
const webPackages = new Set(["node_modules/fflate", "node_modules/yazl", "node_modules/buffer-crc32"]);

// 拼出打包脚本和发布包测试共用的带版本号文件名。
export function windowsArchiveName(version: string): string {
  return `Instagram-Photo-Saver-v${version}-windows-x64.zip`;
}

// 本地默认输出到系统临时目录，GitHub Actions 可用环境变量指定上传目录。
export function releaseDirectory(): string {
  return resolve(process.env.INS_RELEASE_DIR || join(tmpdir(), "instagram-photo-saver", "releases"));
}

// 构建只带 OCR 使用的压缩语言模型。开发依赖和同包的另一套模型留在 npm 安装目录。
export async function copyOcrModels(project: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  for (const language of ["eng", "chi_sim"]) {
    const filename = `${language}.traineddata.gz`;
    const source = join(project, "node_modules", "@tesseract.js-data", language, "4.0.0_best_int", filename);
    await copyFile(source, join(destination, filename));
  }
}

// 复制锁定的运行依赖，保留包内的许可证。应用和 OCR 线程可在没有源码的电脑上运行。
export async function copyRuntimeDependencies(project: string, appDirectory: string): Promise<void> {
  const lock = JSON.parse(await readFile(join(project, "package-lock.json"), "utf8")) as {
    packages: Record<string, { dev?: boolean }>;
  };
  for (const [path, metadata] of Object.entries(lock.packages)) {
    if (
      metadata.dev ||
      !path.startsWith("node_modules/") ||
      path.startsWith("node_modules/@tesseract.js-data/") ||
      webPackages.has(path)
    )
      continue;
    if (path.includes("\\") || path.split("/").includes("..")) throw new Error("运行依赖路径无效。");
    await cp(join(project, path), join(appDirectory, path), { recursive: true });
  }
  await copyOcrModels(project, join(appDirectory, "ocr-models"));
}

// 根据指定的运行时和编译结果组装便携版，项目源码和用户数据均不参与复制。
export async function stageWindowsRelease({
  project,
  runtime,
  built,
  destination,
}: {
  project: string;
  runtime: string;
  built: string;
  destination: string;
}): Promise<void> {
  // 复制 Electron 文件时跳过上游示例应用、缓存标记及将单独命名的 Electron 许可证。
  await cp(runtime, destination, {
    recursive: true,
    filter(source) {
      const item = relative(runtime, source);
      return item !== "LICENSE" && item !== ".archive-sha256" && item !== join("resources", "default_app.asar");
    },
  });

  // 安装项目应用入口和依赖，保留 Electron 与项目各自的许可文件。
  await rename(join(destination, "electron.exe"), join(destination, executableName));
  await copyFile(join(runtime, "LICENSE"), join(destination, "LICENSE.electron.txt"));
  const appDirectory = join(destination, "resources", "app");
  await cp(built, appDirectory, { recursive: true });
  await copyRuntimeDependencies(project, appDirectory);
  for (const notice of noticeFiles) {
    await copyFile(join(project, notice), join(destination, notice));
  }
}
