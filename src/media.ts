// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 图片有直接地址。视频可能只识别出类型和位置，缺少完整文件时由下载器记录失败。
export type Media = ({ kind: "image"; url: string } | { kind: "video"; url?: string }) & { id?: string };

// 短码用于识别帖子和区分归档目录，URL 用于让浏览器打开标准帖子地址。
export interface PostLink {
  shortcode: string;
  url: string;
}

// 验证帖子链接，并把域名、路径和附加参数统一成标准地址。
export function parsePostLink(input: string): PostLink {
  const url = URL.parse(input.trim());
  const match = url && /^\/(?:[\w.]+\/)?(p|reels?)\/([\w-]{1,64})\/?$/.exec(url.pathname);
  if (
    url?.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !["instagram.com", "www.instagram.com", "m.instagram.com"].includes(url.hostname) ||
    !match
  ) {
    throw new Error("请输入 Instagram 帖子或 Reel 的 HTTPS 链接，例如 https://www.instagram.com/p/帖子短码/。");
  }

  const shortcode = match[2];
  const type = match[1] === "p" ? "p" : "reel";
  return { shortcode, url: `https://www.instagram.com/${type}/${shortcode}/` };
}

// 按短码比较当前页面和目标帖，便于识别登录跳转或其他帖子。
export function postIsOpen(url: string, post: PostLink): boolean {
  try {
    return parsePostLink(url).shortcode === post.shortcode;
  } catch {
    return false;
  }
}

// 限制程序只读取允许的 HTTPS 媒体 CDN 地址。
export function isMediaUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      ["cdninstagram.com", "fbcdn.net"].some(
        (domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`),
      )
    );
  } catch {
    return false;
  }
}

// 页面 JSON 的结构会变化，读取属性前先确认值是普通对象形态。
type JsonObject = Record<string, unknown>;

function record(value: unknown): JsonObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
}

function directUrl(value: unknown): string | undefined {
  return typeof value === "string" && isMediaUrl(value) ? value : undefined;
}

// 图片和视频候选可能来自不同字段，按服务端给出的有效像素面积选一份完整文件地址。
function bestVariant(value: unknown): string | undefined {
  if (!Array.isArray(value)) return;
  let best: { url: string; area: number } | undefined;
  for (const variant of value) {
    const candidate = record(variant);
    const url = directUrl(candidate?.url ?? candidate?.src);
    if (!url) continue;
    const pixels =
      Number(candidate?.width ?? candidate?.config_width ?? 0) *
      Number(candidate?.height ?? candidate?.config_height ?? 0);
    const area = Number.isFinite(pixels) ? pixels : 0;
    if (!best || area > best.area) best = { url, area };
  }
  return best?.url;
}

// 识别不同页面结构里的图片或视频。图片有多个候选时，按像素面积选最大的有效地址。
function readMedia(node: JsonObject): Media | undefined {
  // 兼容页面两种媒体 ID 字段，只采用字符串或可精确表示的数字。
  const mediaId = node.pk ?? node.id;
  const id =
    typeof mediaId === "string" || (typeof mediaId === "number" && Number.isSafeInteger(mediaId))
      ? String(mediaId)
      : undefined;
  if (
    node.is_video === true ||
    node.media_type === 2 ||
    node.__typename === "GraphVideo" ||
    typeof node.video_url === "string" ||
    Array.isArray(node.video_versions)
  ) {
    const url = bestVariant(node.video_versions) ?? bestVariant(node.video_resources) ?? directUrl(node.video_url);
    return { kind: "video", id, url };
  }
  const url = directUrl(node.display_url) ?? bestVariant(record(node.image_versions2)?.candidates);
  if (url) return { kind: "image", url, id };
}

// 帖子元数据可能以 Unix 秒或毫秒表示时间，也可能把数字序列化成字符串。
function readPublicationTimestamp(value: unknown): number | undefined {
  const time = typeof value === "string" && /^\d{10,13}$/.test(value) ? Number(value) : value;
  if (typeof time !== "number" || !Number.isSafeInteger(time)) return;
  const milliseconds = time < 100_000_000_000 ? time * 1000 : time;
  const year = new Date(milliseconds).getUTCFullYear();
  if (year >= 2010 && year <= 9999) return milliseconds;
}

// 从内嵌 JSON 查找目标帖的发布时间、媒体清单和轮播线索。
export function readEmbeddedAlbum(
  scripts: string[],
  shortcode: string,
  expectedTotal: number | null,
): {
  items?: Media[];
  total: number | null;
  isCarousel: boolean;
  publishedAt?: number;
} {
  let best: Media[] | undefined;
  let single: Media | undefined;
  let total = expectedTotal;
  let isCarousel = (total ?? 0) > 1;
  let publishedAt: number | undefined;
  for (const script of scripts) {
    let data: unknown;
    try {
      data = JSON.parse(script);
    } catch {
      continue;
    }

    // 用栈遍历多层嵌套数据，只有短码匹配的节点才作为目标帖处理。
    const stack = [data];
    while (stack.length) {
      const value = stack.pop();
      if (Array.isArray(value)) {
        for (const child of value) stack.push(child);
        continue;
      }

      const node = record(value);
      if (!node) continue;
      for (const child of Object.values(node)) {
        if (child && typeof child === "object") stack.push(child);
      }
      if (node.code !== shortcode && node.shortcode !== shortcode) continue;
      publishedAt ??= readPublicationTimestamp(node.taken_at_timestamp) ?? readPublicationTimestamp(node.taken_at);

      // 将两种轮播字段统一成同一份子项列表，后续使用它们在数组中的原始顺序。
      const sidecar = record(node.edge_sidecar_to_children);
      const edges = sidecar?.edges;
      const children = Array.isArray(node.carousel_media)
        ? node.carousel_media
        : Array.isArray(edges)
          ? edges.map((edge) => record(edge)?.node)
          : [];
      const count = node.carousel_media_count ?? sidecar?.count;
      if (typeof count === "number" && Number.isSafeInteger(count) && count > 1) {
        total = Math.max(total ?? 0, count);
      }
      isCarousel ||=
        (total ?? 0) > 1 || children.length > 1 || node.media_type === 8 || node.__typename === "GraphSidecar";
      if (
        children.length === 0 &&
        (node.media_type === 1 ||
          node.media_type === 2 ||
          node.__typename === "GraphImage" ||
          node.__typename === "GraphVideo" ||
          node.is_video === true ||
          typeof node.video_url === "string" ||
          Array.isArray(node.video_versions))
      ) {
        const media = readMedia(node);
        if (
          media &&
          (!single ||
            (media.kind === "video" && single.kind === "image") ||
            (media.kind === single.kind && !single.url && media.url))
        ) {
          single = media;
        }
      }
      if (
        children.length < 2 ||
        (total !== null && children.length !== total) ||
        record(sidecar?.page_info)?.has_next_page === true
      )
        continue;

      // 轮播项都可识别时才接收这份清单，避免把缺失项挤掉后改变编号。
      const items = children.map((child) => {
        const media = record(child);
        return media && readMedia(media);
      });
      if (
        items.every((item): item is Media => item !== undefined) &&
        (!best ||
          items.length > best.length ||
          (items.length === best.length &&
            items.filter((item) => item.url).length > best.filter((item) => item.url).length))
      ) {
        best = items;
      }
    }
  }
  // 轮播数据不足时仅返回已知线索，让调用方到页面上逐张确认。
  const items =
    best && (total === null || best.length === total) ? best : !isCarousel && single ? [single] : undefined;
  return { items, total, isCarousel, publishedAt };
}
