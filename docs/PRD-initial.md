# Instagram 图片下载器 · 产品需求与技术设计文档（PRD）

> 历史设计稿，记录早期浏览器扩展和用户脚本方案。当前 Windows 桌面版以 [首版规格](spec-v1.md) 为准。

| 项目 | 内容 |
| --- | --- |
| 文档版本 | v0.1（Draft） |
| 日期 | 2026-12-03 |
| 状态 | 历史归档 |
| 作者 | 项目发起人 |
| 目标读者 | 作者本人、开源贡献者、代码评审者 |
| 项目形态 | 开源（计划发布至 GitHub） |

---

## 0. TL;DR

做一个**运行在浏览器本地**的 Instagram 图片下载工具：用户在帖子页点一下，工具自动从页面已加载的 JSON 数据中收集所有图片（含轮播图）的**已签名 CDN 地址**，按规则命名并批量下载到本地。

技术上采用**「一个纯函数核心 + 多个平台适配器」**的六边形架构：

- `core`：与运行环境无关的解析、归一化、去重、命名逻辑，纯 TypeScript，可单测；
- 适配器：浏览器扩展（主力）、用户脚本（低成本分发）、Node CLI（进阶）；
- 三个前端共享同一个 `core`，这是本方案「复用性」的核心来源。

形态选型结论：**Chrome 扩展为主，用户脚本为辅，CLI 为可选**（详见第 5 章评分矩阵）。

---

## 1. 背景与问题

### 1.1 用户现状

Instagram 网页端不提供图片下载按钮。用户目前的变通做法是：

1. 打开帖子页；
2. 右键「检查」，在 Elements 面板里找到 `<img>` 节点；
3. 从 `src` 属性中复制 `https://scontent-*.cdninstagram.com/...` 地址；
4. 新标签页打开该地址，右键「图片另存为」。

### 1.2 痛点拆解

| 痛点 | 具体表现 | 影响 |
| --- | --- | --- |
| 步骤繁琐 | 每张图 4–6 次操作 | 单帖 10 张图约 2–3 分钟 |
| 轮播图易漏 | 页面只渲染当前一张，其余在 `carousel_media` 中 | 收藏不完整 |
| URL 会过期 | `oe` 参数控制有效期，通常数小时至数天 | 收藏夹里的链接失效 |
| 命名混乱 | 保存下来是一串哈希文件名 | 无法追溯来源 |
| 无法批量 | 多帖场景下重复劳动 | 效率极低 |

### 1.3 问题定义

> 如何让「保存 Instagram 上我能看到的图片」这件事，从 4–6 步手工操作，降低为**一次点击**，并且保证轮播图完整、文件可追溯、不引入账号安全风险？

关键约束：**Instagram 的 CDN 地址是服务端签名的，工具不应尝试破解或伪造签名，而应在签名有效期内完成「收集 → 下载」。**

---

## 2. 目标与非目标

### 2.1 产品目标

| 编号 | 目标 | 衡量方式 |
| --- | --- | --- |
| G1 | 单帖所有图片（含轮播）一次点击全部下载 | 点击到首文件落盘 < 1.5s，全部完成 < 5s（10 张内） |
| G2 | 下载成功率 ≥ 98%（在支持的页面布局下） | 埋点不上报，通过本地日志统计 |
| G3 | 零账号风险：不读取、不上传任何 cookie 或凭据 | 代码审计 + 权限清单 |
| G4 | 可维护：页面结构变化时，只需改 `core/extract` 一个文件 | 变更影响面评审 |
| G5 | 开源友好：新人 10 分钟内可跑起开发环境 | `README` + `pnpm dev` |

### 2.2 非目标（明确不做）

- ❌ 不绕过登录墙，不访问私密账号内容；
- ❌ 不实现「全站爬取」「按话题批量抓取」；
- ❌ 不做云端服务、不做代下载 API、不收集任何用户数据；
- ❌ 不破解、不伪造 CDN 签名，不逆向私有接口的加密参数；
- ❌ 不提供视频转码、去水印等二次加工能力（P2 再议）；
- ❌ 首版不做 Firefox / Safari 商店发布（架构预留）。

### 2.3 成功指标（发布后 3 个月）

| 指标 | 目标值 |
| --- | --- |
| GitHub Star | ≥ 300 |
| 周活跃安装（扩展 + 脚本） | ≥ 500 |
| 解析失败类 Issue 占比 | < 20% |
| 平均 Issue 首次响应 | < 72h |
| 单次发布回归用例通过率 | 100% |

> 说明：以上为**目标值**，不是现状数据。

---

## 3. 用户与场景

### 3.1 用户画像

| 画像 | 描述 | 核心诉求 |
| --- | --- | --- |
| P1 内容收藏者 | 收藏穿搭、摄影、设计灵感 | 快、全、命名可读 |
| P2 设计/研究人员 | 需要建立本地素材库 | 可批量、可导出元数据、可去重 |
| P3 开源贡献者 | 想修 bug 或加功能 | 代码结构清晰、易测试 |

### 3.2 核心用户旅程

**J1 单帖保存（P0）**

打开帖子 → 点击工具栏图标 → 面板列出 N 张缩略图 → 点击「全部下载」→ 文件落到 `Downloads/instagram/{owner}/{shortcode}_01.jpg` → 面板显示成功数。

**J2 轮播图完整保存（P0）**

同上，但面板显示 `1/8`、`2/8`…，验证 8 张全部落盘且顺序与页面一致。

**J3 URL 过期后重试（P1）**

批量下载中途部分失败 → 工具识别为「签名过期」→ 自动重新拉取页面刷新 URL → 仅重试失败项。

**J4 批量归档（P2）**

在个人主页/收藏页勾选多个帖子 → 逐个进入解析 → 队列下载。

---

## 4. 合规、版权与平台风险（约束条件）

这一章不是免责声明，而是**会反向约束产品设计**的硬条件。

### 4.1 产品定位

- 工具**仅在用户本地运行**，把「用户本来就能在浏览器里看到的图片」保存到本地；
- 所有网络请求由用户浏览器发起，**不经过任何第三方服务器**；
- 不提供、不托管、不分发任何 Instagram 内容。

### 4.2 明确红线

| 红线 | 原因 |
| --- | --- |
| 不自动登录、不模拟登录流程 | 违反 ToS，且极易触发风控封号 |
| 不采集私密账号 / 未关注账号内容 | 侵犯隐私 |
| 不做无上限的批量爬取 | 对平台造成压力，违反 ToS |
| 不内置任何遥测、不收集使用数据 | 开源项目的信任基础 |
| 不将签名 URL 上传到任何服务端 | 防止被滥用为代理下载 |

### 4.3 必要的工程动作

- 仓库根目录放置 `DISCLAIMER.md`，README 顶部一句话说明「仅供个人备份，请遵守 Instagram 服务条款与版权法」；
- 采用 MIT 许可证，但明确「不提供任何担保，使用者自行承担合规责任」；
- 提供 `SECURITY.md`，说明漏洞上报渠道；
- 收到 DMCA 通知时的处理流程写入 `MAINTAINERS.md`；
- Chrome 商店提交时，权限说明必须逐条解释用途（见 9.8）。

### 4.4 对设计的直接影响

1. **默认串行 + 限速**，不提供「无限并发」开关；
2. **只支持用户主动触发的单帖操作**，不做后台自动轮询；
3. **不上架「全站下载器」类功能**，避免被判定为 scraping 工具。

---

## 5. 形态选型（核心决策）

### 5.1 候选方案

| 代号 | 方案 | 一句话描述 |
| --- | --- | --- |
| A | Bookmarklet | 收藏栏一段 `javascript:` 代码，在页面上下文执行 |
| B | 用户脚本 | Tampermonkey / Violentmonkey 脚本，注入页面 |
| C | 浏览器扩展 | MV3 扩展，`chrome.downloads` 落盘 |
| D | Python CLI | 输入 URL，脚本带 cookie 请求并保存 |
| E | 封装现成工具 | 对 gallery-dl / yt-dlp 做 GUI 或封装 |

### 5.2 评估维度与权重

权重依据本项目「要开源、要长期维护、要日常好用」三个前提设定：

| 维度 | 权重 | 含义 |
| --- | --- | --- |
| 复用性 | 20% | 核心逻辑能否被多个前端/平台共享，是否可单测 |
| 实用性 | 20% | 日常使用体验、功能完整度（轮播、批量、命名） |
| 安装门槛 | 15% | 普通用户从零到可用的成本 |
| 账号安全 | 15% | 登录态处理方式带来的风控风险 |
| 分发友好度 | 15% | 在 GitHub / 商店 / 脚本站点的分发与曝光难度 |
| 维护成本 | 15% | 页面改版、平台政策变化带来的长期工作量（分数越高越省心） |

> 评分 1–5 分，分数越高越好；加权总分 = Σ(分数 × 权重)。

### 5.3 评分矩阵

| 维度（权重） | A Bookmarklet | B 用户脚本 | C 扩展 | D Python CLI | E 封装现成工具 |
| --- | --- | --- | --- | --- | --- |
| 复用性（20%） | 2 | 3 | **5** | 4 | **5** |
| 实用性（20%） | 2 | 4 | **5** | 3 | 4 |
| 安装门槛（15%） | **5** | 4 | 3 | 2 | 3 |
| 账号安全（15%） | **5** | **5** | **5** | 2 | 3 |
| 分发友好度（15%） | 4 | 4 | 3 | 4 | 3 |
| 维护成本（15%） | 3 | 4 | 3 | 2 | **5** |
| **加权总分** | **3.35** | **3.95** | **4.10** | **2.90** | **3.90** |

> 说明：D 的复用性按跨语言保守估计为 4；若 CLI 改用 Node/TS 实现，可与 `core` 完全共享，升至 5，但安装门槛不变。

### 5.4 结果解读

**C（扩展）胜在「复用性 + 实用性」，输在「安装门槛 + 分发」。**

- 5 分项：唯一能干净地拆分模块、做单元测试、同时承载完整 UI 的形态；
- 3 分项：需要用户「加载已解压的扩展」或走商店审核，冷启动摩擦大；
- 关键优势：`chrome.downloads` **不受 CORS 约束**，且自动携带登录态，签名 URL 直接落盘，无需处理 cookie。

**B（用户脚本）是「分发效率」最优解。**

- GreasyFork + GitHub 双通道，安装 3 步完成，无需商店审核；
- 缺点是没有 `downloads` API，只能走 `GM_xmlhttpRequest` + Blob，且 UI 空间受限。

**E（封装）分数很高，但不构成产品。**

- 维护成本几乎为零，但差异化也几乎为零：用户为什么不直接用 gallery-dl？
- 可作为 P2 的「高级导出」选项，而不是主线。

**D（CLI）风险最高。**

- 需要用户导出 cookie，登录态易失效，429 处理复杂；
- 但对 P2（研究人员）有独特价值：可脚本化、可定时；
- 结论：作为 `core` 的第二个适配器，**不投入 UI 资源**。

**A（Bookmarklet）适合做「零安装入口」。**

- 代码要压成一行、不能用构建产物、CSP 可能拦截、跨域下载受限；
- 价值在于「README 里贴一段代码，30 秒试用」，可作为营销钩子保留。

### 5.5 结论：核心库 + 双前端

```
                ┌──────────────────────────┐
                │        @igdl/core        │
                │  extract / normalize /   │
                │  naming / dedupe / url   │
                └────────────┬─────────────┘
                             │
        ┌────────────────────┼────────────────────┐
        │                    │                    │
   ┌────▼─────┐        ┌─────▼──────┐      ┌──────▼─────┐
   │ 扩展 MV3 │        │ 用户脚本   │      │  Node CLI  │
   │ 主力     │        │ 低成本分发 │      │ 进阶/归档  │
   └──────────┘        └────────────┘      └────────────┘
```

**决策**：

1. `core` 用 TypeScript 编写，**零 DOM 依赖、零平台 API 依赖**；
2. 首发交付 **扩展（Chrome/Edge）+ 用户脚本** 两个前端，共享 100% 解析逻辑；
3. CLI 延后到 P2，仅作为 `core` 的 Node 适配器，不单独维护解析代码；
4. Bookmarklet 作为 README 里的「试用片段」，不进入正式构建。

---

## 6. 总体架构

### 6.1 分层设计（六边形）

| 层 | 职责 | 依赖 |
| --- | --- | --- |
| Domain（`core`） | 解析页面数据、选出最优图、去重、命名、过期判断 | 无 |
| Ports | 定义 `DownloadPort`、`CollectPort`、`StoragePort` 接口 | 仅类型 |
| Adapters | `chrome.downloads`、`GM_xmlhttpRequest`、`node:fs` | 平台 API |
| Shell（UI） | 悬浮按钮、下载面板、设置页 | Domain + Adapters |

**关键原则**：`core` 的输入是「HTML 字符串 + URL」，输出是 `MediaItem[]`，不碰网络、不碰 DOM（DOM 作为可选入参）。这样同一份代码可以在扩展、脚本、Node（配合 linkedom）中运行，也可以在 CI 里用 fixture 做快照测试。

### 6.2 目录结构（pnpm monorepo）

```
instagram-downloader/
├── packages/
│   └── core/
│       ├── src/
│       │   ├── types.ts          # MediaItem、端口接口
│       │   ├── extract.ts        # JSON blob 扫描 + og:image + DOM 兜底
│       │   ├── normalize.ts      # 选最大尺寸、排序、去重
│       │   ├── naming.ts         # 命名模板引擎
│       │   ├── url.ts            # 域名校验、oe 过期解析
│       │   ├── errors.ts         # 统一错误码
│       │   └── index.ts
│       └── test/
│           └── fixtures/         # 脱敏后的页面快照
├── apps/
│   ├── extension/
│   │   ├── manifest.json
│   │   ├── src/background.ts     # downloads 调用、消息路由
│   │   ├── src/content.ts        # 采集 + 悬浮按钮
│   │   ├── src/panel/            # 下载面板 UI
│   │   └── src/options/          # 设置页
│   ├── userscript/
│   │   ├── src/main.ts
│   │   └── vite.config.ts        # 打包为单文件 IIFE
│   └── cli/                      # P2
├── docs/
│   ├── PRD.md
│   └── ARCHITECTURE.md
├── .github/workflows/ci.yml
├── README.md
├── DISCLAIMER.md
├── SECURITY.md
├── LICENSE
└── package.json
```

### 6.3 核心接口

```ts
// packages/core/src/types.ts
export type MediaKind = 'image' | 'video';

export interface MediaItem {
  /** 帖子短码，如 C8xYzAbCdEf */
  shortcode: string;
  /** 发布者用户名，取不到时为 'unknown' */
  owner: string;
  /** 帖子内序号，从 1 开始，与页面顺序一致 */
  index: number;
  kind: MediaKind;
  /** 已签名的 CDN 地址，可能过期 */
  url: string;
  width: number;
  height: number;
  /** 由 oe 参数解析出的过期时间戳（ms），未知为 null */
  expiresAt: number | null;
  /** 稳定去重键：优先 pk，其次 shortcode+index */
  key: string;
}
```

```ts
// packages/core/src/extract.ts
export interface ExtractInput {
  /** 当前页面的 outerHTML */
  html: string;
  /** 当前页面 URL，用于兜底解析 shortcode */
  url: string;
  /** 浏览器环境可传入 document，启用 DOM 兜底 */
  dom?: Document;
}

export function extractMedia(input: ExtractInput): MediaItem[];
```

```ts
// packages/core/src/ports.ts
export interface DownloadPort {
  save(item: MediaItem, path: string): Promise<void>;
}

export interface CollectPort {
  /** 重新拉取帖子页，用于刷新已过期的签名 URL */
  refresh(shortcode: string): Promise<string>;
}

export interface SettingsPort {
  get<T>(key: string, fallback: T): Promise<T>;
  set<T>(key: string, value: T): Promise<void>;
}
```

### 6.4 主流程

```mermaid
sequenceDiagram
    participant U as 用户
    participant S as Shell 扩展或脚本
    participant C as core
    participant P as 页面
    participant D as DownloadPort

    U->>S: 点击「下载」
    S->>P: 读取当前 DOM / 内嵌 JSON
    P-->>S: HTML
    S->>C: extractMedia({html, url, dom})
    C->>C: 扫描 JSON → 选最大尺寸 → 去重 → 排序
    C-->>S: MediaItem[]
    loop 每张图（串行 + 限速）
        S->>C: buildPath(item, template)
        C-->>S: instagram/owner/shortcode_01.jpg
        S->>D: save(item, path)
        alt 403 / 签名过期
            S->>P: refresh(shortcode) 重新采集
            P-->>S: 新 URL
            S->>D: 重试（最多 2 次）
        end
    end
    S-->>U: 面板显示 N 成功 / M 失败
```

### 6.5 为什么这样拆分能提升复用性

| 变化来源 | 需要改动的层 | 影响文件数 |
| --- | --- | --- |
| Instagram 页面结构改版 | `core/extract.ts` | 1 |
| 新增 Firefox 支持 | `apps/extension/manifest` + 构建脚本 | 2–3 |
| 新增 CLI | 新增 `apps/cli` | 0（复用核心） |
| 下载方式变化（如改 API） | 对应 Adapter | 1 |
| 命名规则需求变更 | `core/naming.ts` | 1 |

对比「把逻辑写死在 content script 里」：同样的改版要同时改扩展、脚本、CLI 三份代码，且没有测试保护。

---

## 7. 功能需求

### 7.1 需求总表

| ID | 功能 | 优先级 | 说明 |
| --- | --- | --- | --- |
| FR-01 | 单帖图片抓取 | P0 | 从当前帖子页解析全部图片 |
| FR-02 | 轮播图完整抓取 | P0 | 遍历 `carousel_media` |
| FR-03 | 一键全部下载 | P0 | 按模板命名落盘 |
| FR-04 | 命名模板 | P0 | 支持变量占位符 |
| FR-05 | 去重 | P0 | 同帖重复点击不重复下载 |
| FR-06 | 签名过期识别与重取 | P0 | 403 时刷新 URL |
| FR-07 | 缩略图选择下载 | P1 | 勾选部分下载 |
| FR-08 | 进度显示与取消 | P1 | 可中断队列 |
| FR-09 | 视频帖支持 | P1 | 下载 `video_url` |
| FR-10 | 元数据导出 | P1 | 同目录写 `meta.json` |
| FR-11 | 多帖批量 | P1 | 主页/收藏页多选 |
| FR-12 | 设置持久化 | P1 | 模板、限速、目录 |
| FR-13 | 暗色主题 | P2 | 跟随系统 |
| FR-14 | 中英双语 | P2 | i18n |
| FR-15 | Node CLI | P2 | 复用 core |

### 7.2 P0 需求详述

#### FR-01 单帖图片抓取

**描述**：在帖子详情页（`/p/{shortcode}/`、`/reel/{shortcode}/`）点击扩展图标后，解析出该帖所有图片资源。

**采集优先级**：

1. `<script type="application/json">` 中的内嵌数据（`display_url`、`image_versions2.candidates`）；
2. `<meta property="og:image">`（单图帖兜底，分辨率可能较低）；
3. DOM 中的 `article img[srcset]`（仅前两者都失败时启用）。

**验收标准**：

- Given 一个单图帖子，When 点击下载，Then 面板显示 1 张且缩略图与原图一致；
- Given 页面包含登录弹窗但内容仍可见，Then 仍能解析出图片；
- Given 页面结构完全未知，Then 返回空数组并提示 `E_NO_MEDIA`，不抛未捕获异常。

#### FR-02 轮播图完整抓取

**描述**：轮播帖需遍历 `carousel_media`，按页面顺序输出，序号从 1 开始连续。

**验收标准**：

- Given 一个 8 图轮播帖，Then 返回 8 项，`index` 为 1–8；
- Given 轮播项尺寸不同，Then 每项都取自身 `candidates` 中的最大尺寸；
- Given 轮播中含视频项，Then 该项 `kind = 'video'`，P0 阶段跳过下载但计入「不支持」计数。

#### FR-03 一键全部下载

**描述**：调用平台下载通道，按命名模板落盘；默认串行，间隔 800–1500ms 随机抖动。

**验收标准**：

- Given 8 张图，Then 全部落盘到 `Downloads/instagram/{owner}/{shortcode}_01.jpg` … `_08.jpg`；
- Given 同名文件已存在，Then 按 `uniquify` 策略重命名，不覆盖；
- Given 中途用户关闭页面，Then 已发起的下载不中断（由浏览器接管）。

#### FR-04 命名模板

**支持变量**：`{owner}` `{shortcode}` `{index}` `{date}` `{width}` `{height}` `{ext}`。

**规则**：

- `{index}` 默认两位补零（`01`），可写 `{index:3}` 指定宽度；
- 非法字符（`/ \ : * ? " < > |`）替换为 `_`；
- 模板为空或渲染结果为空时回退默认值；
- 路径分隔符统一为 `/`，由各平台适配器转换。

**验收标准**：

- Given 模板 `{owner}/{shortcode}_{index}`，Then 输出 `nasa/C8xYz_01.jpg`；
- Given owner 含非法字符，Then 替换后仍能成功落盘；
- Given 模板含未知变量，Then 原样保留并在设置页高亮提示。

#### FR-05 去重

**描述**：同一帖子重复点击时，已成功下载的项跳过；去重键持久化在 `storage.local`。

**规则**：

- 主键：`pk`（媒体 ID）；无 `pk` 时用 `shortcode + index`；
- 记录保留 7 天或最多 500 条，LRU 淘汰；
- 提供「忽略记录，强制重下」开关。

**验收标准**：

- Given 同一帖连续点击两次，Then 第二次提示「已全部下载」且不产生重复文件；
- Given 清除记录后，Then 可重新下载。

#### FR-06 签名过期识别与重取

**描述**：下载返回 403/410，或 `expiresAt - now < 60s` 时，判定为签名失效，触发 `CollectPort.refresh()` 重新解析，仅重试失败项，最多 2 次。

**验收标准**：

- Given URL 已过期，Then 自动刷新并成功下载，用户无感知；
- Given 刷新后仍失败，Then 标记该项失败并给出可操作提示，不阻塞其余项。

### 7.3 P1 需求要点

| ID | 关键点 | 验收要点 |
| --- | --- | --- |
| FR-07 | 面板列出缩略图，默认全选，支持反选 | 仅下载勾选项 |
| FR-08 | 进度条 + 「取消」 | 取消后不再发起新下载，已发起的等待完成 |
| FR-09 | 视频取 `video_url`，扩展名 `.mp4` | 视频与图片混合帖子正确分类 |
| FR-10 | 每帖生成 `meta.json`（短码、作者、时间、文件列表） | JSON 可被 `jq` 解析 |
| FR-11 | 队列化多帖，逐帖串行 | 单帖失败不影响后续 |
| FR-12 | 模板、并发、目录、语言持久化 | 重启浏览器后生效 |

---

## 8. 非功能需求

| 类别 | 要求 |
| --- | --- |
| 性能 | 点击到首文件落盘 < 1.5s；10 张图全部完成 < 5s；解析 1MB HTML < 50ms |
| 体积 | 扩展包 < 150KB（gzip 后），用户脚本 < 80KB |
| 内存 | 不缓存原图二进制，仅传递 URL；峰值 < 50MB |
| 隐私 | 零遥测、零外链请求；除 Instagram 与 CDN 域外不发起任何网络请求 |
| 安全 | 不读取 cookie、不注入远程脚本、不使用 `eval`；CSP 保持默认严格 |
| 兼容 | Chrome/Edge ≥ 114（MV3 稳定版）；用户脚本兼容 Tampermonkey 4.19+ |
| 可访问性 | 面板可键盘操作，按钮有 `aria-label`，对比度 ≥ 4.5:1 |
| 国际化 | 文案集中管理，P0 仅中文，P2 加英文 |
| 可观测性 | 本地调试日志开关，默认关闭；错误码写入面板，不上报 |

---

## 9. 技术设计要点

### 9.1 采集策略：为什么优先读 JSON 而不是 DOM

DOM 里的 `<img>` 有三个不可靠因素：懒加载（未滚动不渲染）、`srcset` 多分辨率、虚拟列表回收节点。页面内嵌 JSON 是服务端一次性下发的完整数据，包含轮播全部条目和所有尺寸候选。

实现上，递归遍历 JSON 对象，收集所有匹配 CDN 域且以图片扩展名结尾的字符串：

```ts
const CDN_RE = /^https:\/\/[^/]*(cdninstagram\.com|fbcdn\.net)\//;
const IMG_RE = /\.(jpg|jpeg|webp|png)(\?|$)/i;

export function walk(node: unknown, out: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  for (const value of Object.values(node as Record<string, unknown>)) {
    if (typeof value === 'string') {
      if (CDN_RE.test(value) && IMG_RE.test(value)) out.add(value);
    } else if (typeof value === 'object') {
      walk(value, out);
    }
  }
}
```

> 注意：单纯 `walk` 只能拿到「有哪些 URL」，拿不到「哪个是第几张、多大尺寸」。所以实际实现需要**带结构地解析**：先定位 `carousel_media[]` 或 `image_versions2.candidates[]`，再按语义取值。`walk` 仅作为最后的兜底扫描。

### 9.2 数据模型与尺寸选择

`image_versions2.candidates` 是按尺寸降序排列的数组，取 `candidates[0]` 通常是最大图。但不做盲目假设，比较 `width × height` 后取最大者，并过滤掉已知的低质量变体（如 `stp=dst-jpg_s150x150`）。

### 9.3 去重与命名

| 场景 | 策略 |
| --- | --- |
| 同帖重复下载 | `pk` 去重，持久化 7 天 |
| 同图不同 URL（签名刷新） | 去除 query 后比对路径 hash |
| 文件名冲突 | 扩展层使用 `conflictAction: 'uniquify'` |
| 跨帖相同图片（转发） | 不去重，按各自 shortcode 保存 |

### 9.4 签名 URL 生命周期

```ts
export function parseExpiry(url: string): number | null {
  const oe = new URL(url).searchParams.get('oe');
  if (!oe || !/^[0-9a-f]+$/i.test(oe)) return null;
  return parseInt(oe, 16) * 1000;
}

export function isStale(item: MediaItem, now = Date.now()): boolean {
  return item.expiresAt !== null && item.expiresAt - now < 60_000;
}
```

**原则**：URL 只在内存中存在，不写入持久化存储（元数据里可存，但需标注「已过期」）。

### 9.5 下载通道对比

| 运行环境 | 通道 | 受 CORS 限制 | 子目录 | 备注 |
| --- | --- | --- | --- | --- |
| 扩展 | `chrome.downloads.download` | 否 | 支持 | 主力方案，推荐 |
| 扩展 | `fetch` + Blob | 是（需 `host_permissions`） | 需 `saveAs` | 仅用于校验/预览 |
| 用户脚本 | `GM_xmlhttpRequest` | 否 | 否 | 需在元数据声明 `@connect` |
| 用户脚本 | `<a download>` | 跨域失效 | 否 | 不采用 |
| Node CLI | `fetch` + `fs.writeFile` | 否 | 支持 | 需带 UA/Referer |

### 9.6 限速与重试

- 默认并发 2，请求间隔 800–1500ms 随机抖动；
- `429`：读取 `Retry-After`，指数退避（1s → 2s → 4s），最多 3 次；
- `403/410`：判定签名过期，走重新采集，最多 2 次；
- 其他 4xx：不重试，标记失败；
- 网络错误：重试 2 次。

### 9.7 错误码

| 码 | 含义 | 用户提示 |
| --- | --- | --- |
| `E_NO_MEDIA` | 未解析到媒体 | 「没找到图片，可能页面结构已变化」 |
| `E_LOGIN_WALL` | 被重定向到登录页 | 「请先登录后再试」 |
| `E_URL_EXPIRED` | 签名过期且刷新失败 | 「链接已过期，请刷新页面重试」 |
| `E_RATE_LIMITED` | 触发限流 | 「请求过于频繁，请稍后再试」 |
| `E_DOWNLOAD_FAILED` | 下载通道报错 | 「下载失败，请检查浏览器下载权限」 |
| `E_PERMISSION` | 缺少必要权限 | 「请在扩展设置中授予下载权限」 |
| `E_UNSUPPORTED` | 视频等暂不支持 | 「该内容类型暂不支持」 |

### 9.8 权限最小化（MV3）

```json
{
  "manifest_version": 3,
  "permissions": ["downloads", "storage", "activeTab", "scripting"],
  "host_permissions": [
    "https://www.instagram.com/*",
    "https://*.cdninstagram.com/*",
    "https://*.fbcdn.net/*"
  ]
}
```

设计取舍：

- **不用 `<all_urls>`**，商店审核与用户信任成本都高；
- **不用常驻 content script**，改为点击图标后用 `activeTab` + `scripting.executeScript` 注入，隐私叙事更干净；
- 悬浮按钮作为可选功能，开启时才注册 content script；
- 所有权限在设置页逐条解释用途，README 同步说明。

### 9.9 测试策略

| 层级 | 方式 | 覆盖 |
| --- | --- | --- |
| 单元测试 | Vitest | `extract` / `naming` / `url` / `dedupe` |
| 快照测试 | 脱敏 HTML fixture | 单图、轮播、视频、登录墙、空页面 |
| 集成测试 | Playwright + 路由拦截 | 扩展端到端下载流程（mock CDN） |
| 手工回归 | 发布前清单 | 真实页面 5 类布局 |

**不在 CI 中请求真实 Instagram**：违反 ToS、结果不稳定、易被封 IP。fixture 由维护者手工脱敏后提交。

---

## 10. UI / UX

### 10.1 入口

- 主入口：点击扩展图标 → 注入采集脚本 → 弹出面板；
- 次入口（可选）：帖子页右下角悬浮按钮（默认关闭）；
- 快捷键（P2）：`Alt+Shift+D`。

### 10.2 面板结构

```
┌─────────────────────────────────┐
│ Instagram 下载器        ⚙  ×   │
├─────────────────────────────────┤
│ @nasa · C8xYzAbCdEf · 8 张      │
│ ┌────┐ ┌────┐ ┌────┐ ┌────┐    │
│ │ ✓  │ │ ✓  │ │ ✓  │ │ ✓  │    │
│ └────┘ └────┘ └────┘ └────┘    │
│ ┌────┐ ┌────┐ ┌────┐ ┌────┐    │
│ │ ✓  │ │ ✓  │ │ ✓  │ │ ✓  │    │
│ └────┘ └────┘ └────┘ └────┘    │
├─────────────────────────────────┤
│ [ 全选 ]  [ 全部下载 (8) ]      │
│ ▓▓▓▓▓▓▓▓░░░░  6/8              │
└─────────────────────────────────┘
```

### 10.3 状态与文案

| 状态 | 展示 |
| --- | --- |
| 解析中 | 骨架屏 + 「正在读取页面…」 |
| 解析成功 | 缩略图网格 + 数量 |
| 解析为空 | 空状态插画 + `E_NO_MEDIA` 文案 + 「反馈问题」链接 |
| 下载中 | 进度条 + 当前文件名 + 取消按钮 |
| 部分失败 | 成功/失败分组，失败项可单独重试 |
| 全部完成 | 「已保存 8 个文件」+ 「打开下载目录」 |

---

## 11. 发布计划（GitHub）

### 11.1 里程碑

| 里程碑 | 周期 | 交付物 | 退出标准 |
| --- | --- | --- | --- |
| M0 骨架 | 第 1 周 | monorepo、core 接口、fixture、CI | `pnpm test` 通过 |
| M1 可用 | 第 2 周 | 扩展单帖 + 轮播下载 | 真实页面 8 图全下 |
| M2 好用 | 第 3 周 | 面板 UI、设置、错误处理、去重 | 5 类布局手工回归通过 |
| M3 发布 | 第 4 周 | 用户脚本、README、v0.1.0 Release | GitHub Release + GreasyFork 上线 |
| M4 增强 | 第 5–8 周 | 视频、批量、元数据、i18n | v0.2.0 |

### 11.2 分发渠道

| 渠道 | 成本 | 收益 | 决策 |
| --- | --- | --- | --- |
| GitHub Releases（zip） | 低 | 开发者用户 | ✅ 必做 |
| GreasyFork（用户脚本） | 低 | 中文用户曝光 | ✅ 必做 |
| Chrome Web Store | $5 + 审核 | 普通用户 | ⚠️ M3 后评估 |
| Edge Add-ons | 免费 | 与 Chrome 同包 | ⚠️ 顺手提交 |
| Firefox AMO | 中（需适配） | 增量用户 | ⏳ P2 |

> 商店审核对「下载器」类扩展较严格，需准备：权限逐条说明、隐私政策页、无远程代码声明、截图与演示视频。

### 11.3 仓库工程规范

- **License**：MIT；
- **包管理**：pnpm workspace；
- **构建**：Vite（扩展用 CRXJS 或自写 manifest 插件）；
- **代码质量**：TypeScript strict、ESLint、Prettier、Husky + lint-staged；
- **CI**：GitHub Actions，`lint → typecheck → test → build`，PR 必过；
- **发布**：`release.yml` 打 tag 自动构建 zip 并附加到 Release；
- **提交规范**：Conventional Commits；
- **Issue 模板**：Bug（含「页面布局」下拉）、Feature、解析失败专用模板（要求附脱敏 HTML 片段）。

### 11.4 README 结构

1. 一句话简介 + 演示 GIF；
2. 免责声明（首屏可见）；
3. 安装（扩展 / 脚本两条路径）；
4. 使用（截图 3 张）；
5. 命名模板说明；
6. 常见问题（解析失败、权限、限流）；
7. 开发（`pnpm i && pnpm dev`）；
8. 贡献指南链接；
9. License。

### 11.5 版本策略

- 语义化版本，`0.x` 阶段允许 breaking change，但需在 CHANGELOG 标注；
- 解析逻辑变更必须附带新 fixture，防止回归；
- 每次 Instagram 大改版后 72h 内发布修复版本，并在 Issue 置顶说明。

---

## 12. 风险登记

| 风险 | 概率 | 影响 | 缓解措施 |
| --- | --- | --- | --- |
| Instagram 页面结构改版导致解析失效 | 高 | 高 | 三级采集策略 + fixture 回归 + 快速发版流程 |
| 商店审核拒绝（下载器类目） | 中 | 中 | 最小权限 + 隐私政策 + 仅 GitHub 分发兜底 |
| 账号被限流/临时封禁 | 中 | 中 | 串行限速、不做自动登录、不做批量爬取 |
| ToS / 版权争议 | 中 | 高 | 明确个人备份定位、免责声明、响应 DMCA |
| 维护者精力不足 | 高 | 高 | 核心逻辑单点收敛、自动化测试、贡献者文档 |
| 被恶意 fork 用于爬取 | 中 | 低 | MIT 许可下的固有风险，README 声明立场 |

---

## 13. 待决问题（Open Questions）

| # | 问题 | 备选 | 建议 |
| --- | --- | --- | --- |
| Q1 | 首发是否包含视频下载？ | 是 / 否 | 否，P1 再做，先保证图片链路稳定 |
| Q2 | UI 是否引入框架？ | 原生 TS / React / Preact | 原生 TS，包体积优先 |
| Q3 | 是否上架 Chrome 商店？ | 是 / 仅 Release | 先 Release + GreasyFork，观察反馈再决定 |
| Q4 | 是否支持「收藏夹批量」？ | 是 / 否 | P2 评估，合规风险较高 |
| Q5 | fixture 如何脱敏？ | 手工 / 脚本 | 脚本替换用户名与 URL 参数，人工复核 |
| Q6 | 是否需要 Firefox 版本？ | 是 / 否 | 架构预留，P2 实现 |

---

## 附录 A · 术语

| 术语 | 解释 |
| --- | --- |
| shortcode | 帖子 URL 中的短标识（如 `C8xYzAbCdEf`），是 media id 的 base64 变体，字母表为 `A-Za-z0-9-_` |
| `oe` | CDN 签名 URL 的过期参数，十六进制 Unix 时间戳 |
| carousel | 轮播帖，一个帖子含多张图/视频 |
| `pk` | Instagram 内部的媒体主键，全局唯一 |
| CDN 签名 | 服务端生成的、带时效的访问凭证，位于 URL 路径与 query 中 |

## 附录 B · 参考与竞品

| 项目 | 关系 | 可借鉴点 |
| --- | --- | --- |
| gallery-dl | 成熟的通用下载器 | 站点适配器模式、命名模板设计 |
| yt-dlp | 视频/图文下载器 | 限速、重试、错误分类 |
| Image Downloader（扩展） | 同类竞品 | 缩略图选择交互 |
| Instagram 官方「下载你的信息」 | 官方路径 | 自有内容归档场景应优先引导 |

**差异化定位**：比 gallery-dl 更「零配置」，比同类扩展更「透明可控」——开源、无遥测、不申请多余权限、轮播解析完整、命名可定制。

---

## 附录 C · 一页纸决策摘要

1. **不要碰签名**：工具只做「收集 + 尽快下载」。
2. **核心逻辑必须与平台解耦**：`core` 纯函数化，是复用性和可测试性的前提。
3. **扩展为主、脚本为辅**：一个负责体验，一个负责分发。
4. **权限最小化**：只申请 `downloads`、`storage`、`activeTab`、`scripting` 与三个域名。
5. **合规是设计约束**：串行限速、不做自动登录、不上传数据、README 首屏免责声明。
6. **测试靠 fixture**：CI 不碰真实站点，解析回归用脱敏快照。
