// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { IpcMainInvokeEvent } from "electron";
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from "electron";
import { applicationDataDirectory, defaultDownloadDirectory, productName } from "../app-paths.ts";
import { runBrowserDownload } from "../browser.ts";
import { readDirectoryPreference, saveDirectoryPreference } from "./preferences.ts";
import { createDownloadQueue } from "./queue.ts";

// Electron 主进程负责启动窗口和下载任务，并提供文件系统等本机操作。
async function start(): Promise<void> {
  app.setName(productName);
  // 在创建窗口和请求单实例锁之前确定用户数据目录，区分开发版、发布版和显式指定的目录。
  const development = !app.isPackaged && app.commandLine.hasSwitch("ins-development");
  const specifiedData = app.commandLine.getSwitchValue("user-data-dir");
  const settingsDirectory = specifiedData ? resolve(specifiedData) : applicationDataDirectory(development);
  mkdirSync(settingsDirectory, { recursive: true });
  app.setPath("userData", settingsDirectory);

  // 同一个应用数据目录只保留一个运行实例。
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }

  // 从应用数据目录读取上次选择的保存位置，并为下载浏览器指定独立配置目录。
  const rendererFile = new URL("./index.html", import.meta.url);
  const preferences = join(settingsDirectory, "preferences.json");
  const profile = join(settingsDirectory, "browser");
  const defaultDirectory = development
    ? join(settingsDirectory, "photos")
    : defaultDownloadDirectory(app.getPath("downloads"));
  let directory = await readDirectoryPreference(preferences, defaultDirectory);
  let window: BrowserWindow | undefined;
  let quitting = false;
  let closeRequested = false;

  // 主进程按顺序处理帖子，窗口收取每条的进度、登录提示或结果。
  const queue = createDownloadQueue(
    (post, output, options) =>
      runBrowserDownload(profile, post, output, { ...options, version: app.getVersion() }),
    (update) => {
      if (window && !window.webContents.isDestroyed()) window.webContents.send("desktop:update", update);
    },
  );

  // 处理进程间通信（IPC）前，确认请求来自这个窗口中加载的本地页面主框架。
  function trust(event: IpcMainInvokeEvent): BrowserWindow {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      event.senderFrame?.url !== rendererFile.href
    ) {
      throw new Error("无法确认窗口来源。");
    }
    return window;
  }

  // 目录相关接口读取当前设置，或通过系统对话框选取并记住新位置。
  ipcMain.handle("desktop:settings", (event) => {
    trust(event);
    return { directory, version: app.getVersion() };
  });
  ipcMain.handle("desktop:choose-directory", async (event) => {
    const owner = trust(event);
    const selection = await dialog.showOpenDialog(owner, {
      title: "选择照片保存目录",
      defaultPath: directory,
      properties: ["openDirectory", "createDirectory"],
    });
    const chosen = selection.filePaths[0];
    if (selection.canceled || !chosen) return null;
    await saveDirectoryPreference(preferences, chosen);
    directory = chosen;
    return directory;
  });
  // 提交一条或多条链接。校验由队列和单帖任务负责，选择的目录一并传入。
  ipcMain.handle("desktop:start", (event, link: unknown) => {
    trust(event);
    if (typeof link !== "string") throw new Error("请输入 Instagram 图片帖链接。");
    return queue.start(link, directory);
  });
  // 窗口只指定队列索引。原帖地址、原目录和重试依据由主进程保留。
  ipcMain.handle("desktop:retry", (event, index: unknown) => {
    trust(event);
    return typeof index === "number" && Number.isSafeInteger(index) && queue.retry(index);
  });
  // 继续、取消和跳过都由队列转发给当前正在运行的任务。
  ipcMain.handle("desktop:resume", (event) => {
    trust(event);
    queue.resume();
  });
  ipcMain.handle("desktop:cancel", (event) => {
    trust(event);
    queue.cancel();
  });
  ipcMain.handle("desktop:skip", (event) => {
    trust(event);
    queue.skip();
  });
  // 打开主进程记录的结果目录，路径由实际下载结果决定。
  ipcMain.handle("desktop:open-folder", async (event, index: unknown) => {
    trust(event);
    const savedDirectory =
      typeof index === "number" && Number.isSafeInteger(index) ? queue.resultDirectory(index) : undefined;
    if (!savedDirectory) throw new Error("当前没有可打开的结果目录。");
    const error = await shell.openPath(savedDirectory);
    if (error) throw new Error(error);
  });

  // 重复启动时把现有窗口带回前台。
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on("window-all-closed", () => app.quit());
  // 第一次收到退出请求时先等待下载任务收尾，然后才允许应用退出。
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    if (closeRequested) return;
    closeRequested = true;
    void queue.close().finally(() => {
      quitting = true;
      app.quit();
    });
  });

  // Electron 准备就绪后创建窗口。界面在沙箱里运行，通过预加载脚本使用有限的主进程接口。
  await app.whenReady();
  Menu.setApplicationMenu(null);
  const mainWindow = new BrowserWindow({
    title: development ? "Instagram 照片保存器（开发版）" : "Instagram 照片保存器",
    width: 680,
    height: 560,
    minWidth: 495,
    minHeight: 400,
    useContentSize: true,
    show: false,
    backgroundColor: "#e7ede8",
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  window = mainWindow;
  if (development) mainWindow.on("page-title-updated", (event) => event.preventDefault());
  // 桌面窗口只加载本地界面，访问 Instagram 的工作交给单独启动的 Chrome 或 Edge。
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event) => event.preventDefault());
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.on("closed", () => {
    window = undefined;
  });
  await mainWindow.loadFile(fileURLToPath(rendererFile));
}

// 启动失败时用系统对话框显示错误，再关闭应用。
void start().catch((error: unknown) => {
  dialog.showErrorBox(productName, error instanceof Error ? error.message : "应用启动失败。");
  app.quit();
});
