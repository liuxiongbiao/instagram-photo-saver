// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 定位并校验 Electron 运行时，准备桌面编译所用的类型声明。
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

// 固定 Windows x64 构建使用的 Electron 版本。
const version = "45.6.1";
const archiveName = `electron-v${version}-win32-x64.zip`;
// 构建前按这个版本的预期 SHA-256 校验运行时和类型文件。
const archiveHash = "e7677a96d51a3c6f4eb6b3d9fc68600f50720e31b9d9ce2f5afab1bbe091348d";
const typesHash = "935ef23d06c8beb7c69e82ccd169c49650bf90887916fa0877ec7222c86b8086";
const cache = join(tmpdir(), "instagram-photo-saver", `electron-v${version}`);

// 确认下载或解压用的临时目录确实位于 Electron 缓存内。
async function checkedStaging(path: string): Promise<string> {
  const resolved = await realpath(path);
  if (dirname(resolved) !== (await realpath(cache))) throw new Error("临时目录不在 Electron 缓存目录中。");
  return resolved;
}

// 分块读取文件计算 SHA-256，避免一次把整个大归档载入内存。
export async function sha256(path: string): Promise<string> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest("hex");
}

// 文件不可读或校验不符时视为缓存未命中。
async function matches(path: string, digest: string): Promise<boolean> {
  return (await sha256(path).catch(() => "")) === digest;
}

// 优先复用校验通过的缓存。下载到临时位置的文件通过校验后才进入缓存。
async function verifiedAsset(name: string, digest: string, alternate: string[] = []): Promise<string> {
  await mkdir(cache, { recursive: true });
  const target = join(cache, name);
  for (const filename of [name, ...alternate]) {
    const path = join(cache, filename);
    if (await matches(path, digest)) return path;
  }

  const staging = await checkedStaging(await mkdtemp(join(cache, "download-")));
  const temporary = join(staging, name);
  try {
    // 优先尝试官方发布地址，再尝试镜像，两个来源都使用相同的校验值。
    const origins = [
      "https://github.com/electron/electron/releases/download/v",
      "https://npmmirror.com/mirrors/electron/v",
    ];
    for (const origin of origins) {
      try {
        const response = await fetch(`${origin + version}/${name}`, { signal: AbortSignal.timeout(120_000) });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          continue;
        }
        await pipeline(Readable.fromWeb(response.body as NodeReadableStream), createWriteStream(temporary));
        if (!(await matches(temporary, digest))) continue;
        await rename(temporary, target);
        return target;
      } catch {
        // 当前来源请求或写入失败时，继续尝试下一个来源。
      }
    }
    throw new Error(`无法取得校验通过的 Electron 文件 ${name}。请检查网络后重试。`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

// 给本次编译复制经过校验的 Electron 类型声明。
export async function installDesktopTypes(destination: string): Promise<void> {
  const source = await verifiedAsset("electron.d.ts", typesHash);
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(source, destination);
}

// 返回可直接启动或打包的 Electron 运行时目录，仅支持 Windows x64。
export async function desktopRuntime(): Promise<string> {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("桌面构建需要 Windows x64。");
  }

  const unpacked = join(cache, "win32-x64");
  const executable = join(unpacked, "electron.exe");
  // 解压标记与当前归档匹配且可执行文件存在时，复用已解压的运行时。
  const ready = await readFile(join(unpacked, ".archive-sha256"), "utf8").catch(() => "");
  if (ready === archiveHash) {
    await access(executable);
    return unpacked;
  }

  const archive = await verifiedAsset(archiveName, archiveHash, ["electron-mirror.zip", "electron-segmented.zip"]);
  const staging = await checkedStaging(await mkdtemp(join(cache, "runtime-")));
  try {
    const extraction = spawnSync("tar.exe", ["-xf", archive, "-C", staging], {
      stdio: "inherit",
      windowsHide: true,
    });
    if (extraction.error || extraction.status !== 0) throw new Error("Electron 运行时解压失败。");
    // 完整解压后才写入标记并移动到正式缓存路径。
    await writeFile(join(staging, ".archive-sha256"), archiveHash);
    await rename(staging, unpacked);
    return unpacked;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
