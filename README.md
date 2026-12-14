# Instagram Photo Saver

在 Windows 上粘贴 Instagram 帖子或 Reel 链接，把照片、动图和视频按原帖顺序保存到本地。遇到少图或单项保存失败时，可以在结果里查看对应位置，并补下能核对的失败项。

A Windows desktop app for saving photos, animations, and videos from Instagram posts and Reels in their original order.

[下载和使用](#下载和使用) · [保存结果与重试](#保存结果与重试) · [本地素材库](#本地素材库) · [网页试用版](#网页试用版) · [在 PyCharm 中运行](#在-pycharm-中运行) · [项目结构](#项目结构) · [测试与发布](#测试与发布)

## 下载和使用

需要 **Windows x64**。从 Instagram 链接保存媒体时需要 Chrome 或 Edge。发布包内含 Electron，完整解压后即可运行。

### 下载并启动

1. 在仓库的 **Releases** 下载带版本号的 `Instagram-Photo-Saver-v…-windows-x64.zip`，也可以在本机[打包](#打包与发布)。如果从 **Actions → Windows validation** 下载，先解开构建产物的外层压缩包，取出带版本号的 ZIP。
2. 完整解压，双击解压目录里的 `Instagram Photo Saver.exe`。从旧版升级时，先关闭旧窗口，再从新版目录启动。窗口底部的版本号应与 ZIP 文件名一致。

### 图文使用步骤

1. **复制帖子或 Reel 链接。** 在 Instagram 打开想保存的帖子，通过分享菜单复制链接。将链接粘贴到「帖子链接」输入框。点击「更改」可指定保存目录。

   ![v0.3.0 桌面版，已粘贴示例帖子链接，下方有另存一份选项和本地素材库入口](docs/screenshots/desktop-start.png)

2. **开始保存。** 点击「保存媒体」或按 Enter。多条链接可以每行一条粘贴，手动换行用 Shift+Enter。程序按顺序处理，单帖失败后继续下一条。
3. **遇到登录提示时继续。** 在程序打开的 Chrome 或 Edge 窗口登录，回到工具点击「继续读取」，程序会重新打开原帖。登录有效期内可以复用会话。批量保存时也可以「跳过当前帖」或「取消队列」，已经保存的文件会保留。
4. **查看结果。** 完成后核对已保存数量与每个位置的状态，点击「打开文件夹」查看媒体和保存记录。批量处理时，点击任一队列条目可查看该帖结果。

   ![混合轮播的保存结果，四个原帖位置分别保存为照片、视频或动图](docs/screenshots/desktop-result.png)

本文截图取自 v0.3.0 Windows 发布包，使用合成帖子、导出包和示例保存路径。

请仅保存你拥有或获授权保存的内容。

## 保存结果与重试

发布版默认保存到 Windows 下载目录下的 `Instagram Photo Saver`。点击「更改」可以选择其他位置，程序会记住你的选择。每帖有独立目录，文件名里的数字对应原帖位置。

从 v0.3.1 起，新保存的照片和动图按帖子发布时间命名，例如 `12月10日-1.jpg`。程序会读取原帖的元数据和页面日期，并按电脑本地时区换算。只有无法核实原帖日期时，文件名才会显示「日期未知」。一个混合轮播的保存结果可能如下。

```text
Instagram Photo Saver/
└── post-Abc123/
    ├── 12月10日-1.jpg
    ├── Abc123_02.mp4
    ├── 12月10日-3.gif
    └── download-report.json
```

- **媒体格式**　照片、GIF、动态 WebP 和 APNG 按原格式保存。视频和 Reel 需要帖子提供可直接下载的完整视频文件。只有分段流或封面可用时，该项会记为失败，同帖的其他媒体继续保存。
- **核对完整性**　结果按原帖位置标示「已保存」「失败」和「待确认」。能核实总数时会显示预期数量，无法确认轮播读完时会提示。目录里的 `download-report.json` 保存逐项记录。

### 只补失败项

如下图所示，第 3 项收到图片服务的 HTTP 503 响应，其余位置已经保存。点击当前结果里的「重试失败项」，程序会重新读取原帖，核对位置和媒体后补下第 3 项，继续使用原目录。

![测试中第 3 项下载失败，其他位置已保存，结果区显示重试失败项按钮](docs/screenshots/desktop-retry.png)

如果原帖已修改，或原位置无法核对，程序会说明原因并保留上次结果。只缺少少数媒体时，可直接从当前结果重试。

反馈保存问题时，请提供窗口底部的版本、界面显示的失败阶段，以及可分享的失败项编号和错误信息。

## 本地素材库

### 查看下载历史

点击「本地素材库」可以查看以前的下载，按帖子链接、归档日期、标题或标签搜索，并预览照片、打开视频。以前保存在其他位置的帖子，可通过「添加归档目录」重新索引。重复提交会显示当前保存目录里已有的文件，勾选「另存一份」会建立新目录。

上次队列未结束时，重新打开程序后可以点击「继续上次队列」。有原帖媒体指纹的记录支持在原目录补存。上次全部失败且无法核对原位置的任务会重新读取原帖。

在同一应用数据目录下更换素材保存位置时，保留完整的帖子目录及其下载记录，再把新路径添加到素材库。v0.3.1 及更早的记录请先用新版在原位置打开一次素材库，让程序迁移标签和可核对的 OCR 索引。迁移后随帖子目录一起移动 `.ins-archive-id` 文件。

![本地素材库的下载记录，选中一条混合轮播后可查看四个已保存的文件](docs/screenshots/library-history.png)

### 离线导入账户导出包

点击「离线导入 ZIP」，选择从 Instagram 账户中心下载的 **JSON 格式**导出包。分卷可一次选中多个 ZIP。程序在本机读取帖子和 Reels 索引，只复制索引引用的受支持媒体。导入完成后，可以在素材库查看新增数量并预览图片。选择同一导出包可以修补缺失项。

![离线导入 ZIP 完成后显示新增数量，选中导入的记录可预览图片](docs/screenshots/library-import.png)

### 识别并搜索图片文字

在素材库选中一条记录，点击「离线识别图片文字」。程序会用自带的简体中文和英文语言包识别这条记录的图片。识别后的文字可在文件旁展开，也可直接输入搜索框。用空格分隔多个关键词，例如 `活动海报 已授权`，可以同时匹配图片文字和标签。索引保存在本机，重启后仍可搜索。刷新后，被替换或移走的图片不再沿用旧文字。识别时可以取消，已完成的结果会保留。

![用图片里的「本地文字归档」搜回素材，并展开查看识别出的中英文文字](docs/screenshots/library-ocr.png)

开发任务和验收标准见 [TODO](docs/TODO.md)。

## 网页试用版

网页支持可公开读取的帖子和 Reel。图片、动图与完整视频按原帖顺序预览，可以单独保存或下载整组 ZIP。照片用浏览器时区下的发帖日期命名，例如 `12月10日-1.jpg`。需要登录的帖子可用 Windows 版处理。请仅保存你拥有或获授权保存的内容。

1. 每行粘贴一个链接，点击「读取链接」。队列逐条处理，每条链接都有独立结果。刷新或断线后可以点击「继续队列」。暂停时提交新链接会追加到待处理项后面，最多同时保留 10 个待处理链接。
2. 展开某条任务的结果来检查已保存项、失败位置和待确认位置。读取超时时仍能下载已经保存的媒体。临时结果有效时，「重试失败项」会重新核对原帖并补存可确认的位置。
3. 在「本地素材库」查看已缓存的下载。再次粘贴同一帖子时会优先使用本地结果。需要检查原帖是否更新时，勾选「重新读取本地已有的帖子」。
4. 将 Instagram 账户中心导出的 JSON 格式 ZIP 导入素材库。导出包有多个分卷时，可以一起选中。网页会跳过校验失败的媒体。重新导入正确的 ZIP 可以修复旧版保存的损坏素材。支持按链接、日期、标签和文字筛选已保存的素材。
5. 点击「识别图片文字」运行简体中文和英文 OCR。首次使用会从网页自己的服务器加载识别引擎和语言包。先完成一次识别，之后断网也能打开此前用过的网页、导入 ZIP、继续识别和搜索。

从 ZIP 导入的媒体、下载历史、标签和识别结果保存在当前浏览器。换浏览器或清除该站点的数据后，需要重新导入或下载。最终文件可以通过单独下载或 ZIP 保存在系统目录。

### 本地运行网页

在项目根目录的 PyCharm 终端运行以下命令。Windows 本机可使用已安装的 Chrome 或 Edge。

```powershell
npm.cmd ci
npm.cmd run web
```

用浏览器打开 `http://127.0.0.1:8080`。如果端口已被占用，可在启动前设置 `$env:PORT='8081'`。服务端临时文件保留十分钟，服务退出时清理。离线能力需要使用本机地址或 HTTPS。

网页通过 `POST /api/jobs` 发送含 `url` 和可选 `timeZone` 的 JSON，通过 `GET /api/jobs/:id` 查询进度和下载地址，通过 `POST /api/jobs/:id/retry` 重试可核对的失败项。接口使用会话 Cookie 验证任务归属。网页每批提交最多 10 个链接，每张图片最多 16 MiB，每个视频最多 96 MiB，单帖累计上限 128 MiB。离线导入每批 ZIP 的压缩体积上限是 256 MiB。

### 把网页部署到服务器

仓库的 `Dockerfile` 安装 Node.js、Chromium 和启动依赖。部署时选择支持 Chromium 沙盒的容器主机。按照 Playwright 容器文档为非 root 用户配置 seccomp，并使用 HTTPS 反向代理保留请求的 `Host`。健康检查路径为 `/healthz`。 [Playwright 容器文档](https://playwright.dev/docs/docker)

```sh
docker build -t instagram-photo-saver-web .
docker run --rm --init --security-opt seccomp=./seccomp_profile.json -p 127.0.0.1:8080:8080 instagram-photo-saver-web
```

`seccomp_profile.json` 使用上面文档提供的 Chromium 配置。容器默认启用 HTTPS 会话 Cookie。仅在本机用 HTTP 试跑时，可给 `docker run` 加上 `-e INS_WEB_SECURE_COOKIE=0`。对外开放前，先从目标服务器用获授权的单图和轮播验证实际读取、顺序、日期和 ZIP 下载，并按服务器容量设置访问速率与网络出口限制。

## 本地开发

项目以 **TypeScript** 编写。**Electron** 提供桌面窗口，**HTML 和 CSS** 定义界面，**Playwright** 操作本机安装的 Chrome 或 Edge。桌面端和命令行共用下载逻辑。

### 在 PyCharm 中运行

准备 Windows x64、Chrome 或 Edge，以及 [Node.js 22.18 或更新版本](https://nodejs.org/en/download)。在 PyCharm 打开包含 `package.json` 的项目根目录，在底部的 **Terminal** 中运行下面的命令。

```powershell
node --version
npm.cmd ci
npm.cmd start
```

首次运行或 `package-lock.json` 变更后执行 `npm.cmd ci`。平时启动只需 `npm.cmd start`。首次构建会下载、校验并缓存项目指定版本的 Electron。若刚安装 Node.js 后终端找不到命令，重开 PyCharm 再试。

也可以在 **Run → Edit Configurations** 下添加 **Node.js** 运行配置。脚本选 `scripts/desktop.ts`，应用参数填 `start`，工作目录选项目根目录。此入口由 PyCharm 的 Node.js 插件提供。 [PyCharm 运行配置文档](https://www.jetbrains.com/help/pycharm/run-debug-configuration-node-js.html)

### 命令行

在项目根目录运行以下命令。将示例链接换成实际帖子，第二个参数为可选的保存目录。也可以直接运行 `npm.cmd run cli`，按提示粘贴一条链接。

```powershell
npm.cmd run cli -- "https://www.instagram.com/p/Abc123/" "D:\图片\Instagram"
```

### 开发版和发布版的数据目录

| 用途 | 开发版和命令行 | Windows 发布版 |
| --- | --- | --- |
| 本地应用数据 | `%LOCALAPPDATA%\Instagram Photo Saver Dev` | `%LOCALAPPDATA%\Instagram Photo Saver` |
| 默认保存位置 | 开发版数据目录下的 `photos` | Windows 下载目录下的 `Instagram Photo Saver` |

开发版和发布版分别保存设置和浏览器会话。命令行复用开发版的浏览器会话。开发编译和测试使用系统临时目录，`npm.cmd run build` 会打印保留的临时构建路径。本地可以把发布产物放在 Git 忽略的 `out/` 下。

## 项目结构

从 [`src/desktop/main.ts`](src/desktop/main.ts) 看桌面入口，从 [`src/cli.ts`](src/cli.ts) 看命令行入口。要跟踪媒体从帖子到文件的过程，可以直接读 [`src/downloader.ts`](src/downloader.ts)。

```text
.
├── src/
│   ├── desktop/              Electron 窗口、进程通信和任务队列
│   │   ├── main.ts           主进程入口、窗口和系统目录操作
│   │   ├── preload.cts       向界面暴露约定好的主进程接口
│   │   ├── protocol.ts       IPC 接口、任务状态和进度类型
│   │   ├── renderer.ts       接收链接，渲染队列、进度和结果
│   │   ├── library-ui.ts     素材库、搜索、标签和图片预览
│   │   ├── index.html        桌面窗口结构
│   │   ├── styles.css        桌面窗口样式
│   │   ├── queue.ts          按顺序执行链接，保留每帖的结果
│   │   ├── job.ts            管理单帖任务、登录等待、取消和重试
│   │   └── preferences.ts    读取和写入保存目录设置
│   ├── archive/
│   │   ├── catalog.ts       下载历史、标签和待处理队列
│   │   ├── import.ts        读取 Instagram ZIP 并归档媒体
│   │   ├── export-format.mjs  桌面与网页共用的导出索引、媒体类型和帖子链接解析
│   │   ├── ocr-engine.ts    启动和停止离线识别线程
│   │   ├── ocr-worker.ts    使用本地语言包识别图片
│   │   ├── ocr-index.ts     保存识别文字并校验图片是否变化
│   │   ├── reports.ts       检查本地报告并恢复可核对的媒体
│   │   ├── search.ts        筛选桌面素材记录
│   │   └── search-text.mjs  桌面和网页共用的关键词及 OCR 匹配
│   ├── web/
│   │   ├── index.ts         网页服务启动入口
│   │   ├── server.ts        提供页面、会话隔离的任务接口和媒体下载
│   │   ├── jobs.ts          服务端队列、失败项重试和临时结果回收
│   │   ├── browser.ts       读取公开帖子并限制网页任务的媒体大小
│   │   └── public/          网页布局、下载队列、本地素材库、ZIP 导入和离线 OCR
│   ├── cli.ts                命令行入口
│   ├── browser.ts            启动 Chrome 或 Edge，管理专用会话
│   ├── downloader.ts         下载、写盘、记录结果和重试失败项
│   ├── viewer.ts             读取页面与轮播，核对媒体位置和完整性
│   ├── media.ts              校验帖子链接，解析媒体与规格
│   ├── diagnostics.ts        标记失败阶段，清理错误中的敏感链接
│   └── app-paths.ts          定义开发版和发布版的应用数据路径
├── scripts/
│   ├── desktop.ts            开发启动、类型检查和打包入口
│   ├── distribution.ts       定义发布包名称、输出位置和目录结构
│   └── electron-runtime.ts   下载、校验和缓存 Electron
├── test/
│   ├── archive.test.ts           本地记录、恢复、搜索和导入测试
│   ├── browser.test.ts           Chrome 与 Edge 启动时的沙盒选项测试
│   ├── downloader.test.ts        媒体识别、下载与保存结果测试
│   ├── ocr.test.ts               OCR、搜索索引和取消测试
│   ├── fixtures/ocr-sample.png    人工生成的中英文辨识样例
│   ├── desktop-workflow.test.ts  单帖任务流程测试
│   ├── desktop-queue.test.ts     多链接队列测试
│   ├── desktop-ui.test.ts        窗口输入、结果展示和打开目录测试
│   ├── release.test.ts           Windows 便携包布局测试
│   ├── web.test.ts               网页预览、补存、队列恢复和断网素材库测试
│   ├── packaged-smoke.ts         解压后的发布版启动与下载测试
│   └── media-fixtures.ts         模拟帖子、媒体和网络故障
├── docs/
│   ├── TODO.md               本地素材归档的开发清单
│   ├── spec-v1.md            当前 v0.2 规格和验收标准
│   ├── PRD-initial.md        早期 Chrome 扩展方案
│   ├── screenshots/         v0.3.0 发布包的下载、导入和 OCR 截图
│   │   ├── desktop-start.png
│   │   ├── desktop-result.png
│   │   └── desktop-retry.png
│   └── desktop-preview.png   v0.1.0 界面截图
├── .github/
│   └── workflows/
│       └── windows.yml       Windows CI、打包和构建产物上传
├── package.json              npm 命令、运行时要求和依赖
├── Dockerfile                网页服务的 Chromium 容器配置
├── package-lock.json         锁定依赖版本
├── tsconfig.json             源码、脚本和测试共用的 TypeScript 配置
├── tsconfig.build.json       桌面程序编译配置
├── biome.json                代码检查和格式配置
├── .gitignore                本地依赖、IDE 缓存和旧输出目录的排除规则
├── README.md                 使用、开发和发布说明
├── LICENSE                   Apache-2.0 许可证
├── NOTICE                    项目署名
└── THIRD_PARTY_NOTICES       第三方许可
```

### 一条链接如何变成文件

1. **接收任务。** 桌面界面通过 Electron 的进程间通信（IPC）把链接交给主进程，再由队列逐帖执行。命令行接收单条链接后，直接进入共享的浏览器流程。
2. **读取帖子。** `browser.ts` 打开专用会话后调用 `downloader.ts`。下载器打开原帖，借助 `viewer.ts` 和 `media.ts` 从页面数据识别媒体、原帖位置和预期数量。需要登录时，等待用户确认后重新访问原帖。
3. **保存并回报。** 下载器按位置将媒体写入帖子目录，记录逐项状态并回报进度。桌面版展示可操作的结果，命令行将结果打印到终端。

当前行为和验收标准见 [v0.2 规格](docs/spec-v1.md)，早期 Chrome 扩展方案见 [历史 PRD](docs/PRD-initial.md)。

## 测试与发布

### 开发检查

```powershell
npm.cmd run lint
npm.cmd run typecheck
npm.cmd test
```

常规测试使用固定页面或替身接口，覆盖原帖重新读取、轮播完整性、按位置重试、取消、队列和目录记忆。网页测试用真实浏览器加载合成轮播与导出包，断网后检查导入、OCR、检索和 ZIP 下载。测试夹具见 [`test/media-fixtures.ts`](test/media-fixtures.ts) 和 [`test/fixtures/ocr-sample.png`](test/fixtures/ocr-sample.png)。

### 打包与发布

```powershell
npm.cmd run package:win
npm.cmd run test:packaged
```

打包默认写入 `%TEMP%\instagram-photo-saver\releases`，生成带版本号的 ZIP 和同名的 `.zip.sha256` 校验文件。可在运行前设置 `$env:INS_RELEASE_DIR` 指定输出目录，例如 `(Join-Path $PWD 'out')`。若要验证一份已下载的 ZIP，将该变量指向 ZIP 和校验文件所在的目录，再运行 `npm.cmd run test:packaged`。

[`Windows validation`](.github/workflows/windows.yml) 在 GitHub Actions 中运行检查、全量常规测试、打包和发布包测试，并将 ZIP 和 SHA-256 文件上传为 `Instagram-Photo-Saver-Windows-x64` 构建产物。正式发布时，将这两个文件作为对应版本的 **GitHub Release** 附件上传。源码提交保留源码、测试、配置、锁文件、文档和许可文件。

发布包测试会核对 SHA-256、启动解压后的程序，并用合成帖子验证写盘、失败项补存和队列继续执行。测试也会导入合成素材，验证英文和简体中文字的离线识别与搜索。公开发布前，用一台未配置过项目的 Windows x64 电脑从下载 ZIP 开始走完流程。用获授权的真实帖子分别验收单图、混合轮播、动图、Reel、登录恢复和失败项补存，抽查已保存的视频能否正常播放。

## 许可与署名

项目由 liuxiongbiao 发起，采用 [Apache-2.0](LICENSE)。二次分发时请保留项目署名和适用的许可文件，并标明修改过的文件。 [项目署名](NOTICE) · [第三方许可](THIRD_PARTY_NOTICES)
