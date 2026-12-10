// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 桌面版和网页版共用 Instagram 导出索引结构、媒体类型和相对路径解析。
export const metadataPattern =
  /(?:^|\/)(?:(?:your_instagram_activity\/)?(?:content|media)\/)?(?:posts(?:_\d+)?|reels(?:_\d+)?|igtv(?:_\d+)?)\.json$/i;

export const imageTypes = Object.freeze({
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".apng": "image/apng",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
});

export const videoTypes = Object.freeze({
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
});

export function extensionOf(filename) {
  const name = filename.split(/[/\\]/).at(-1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot).toLowerCase() : "";
}

export function mediaKind(filename) {
  const ext = extensionOf(filename);
  if (Object.hasOwn(imageTypes, ext)) return "image";
  if (Object.hasOwn(videoTypes, ext)) return "video";
}

export function recordObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

export function hasControlCharacters(value) {
  return Array.from(value).some((character) => character.charCodeAt(0) < 32);
}

// 路径只用于在 ZIP 内查找条目。写出的媒体名始终由程序生成。
export function relativeMedia(uri) {
  if (typeof uri !== "string" || !mediaKind(uri) || /[:\\]/.test(uri) || hasControlCharacters(uri)) return;
  if (uri.split("/").some((part) => !part || part === ".." || part === ".")) return;
  return uri;
}

function parseDate(value) {
  const seconds =
    typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
  const date = new Date(seconds * 1000);
  if (seconds > 0 && Number.isFinite(date.valueOf())) return date.toISOString();
}

export function parsePosts(value, prefix, canonicalPost) {
  const json = recordObject(value);
  const list = Array.isArray(value)
    ? value
    : (json?.ig_reels_media ?? json?.ig_posts ?? json?.posts ?? json?.reels);
  if (!Array.isArray(list)) return [];
  return list.flatMap((row) => {
    const info = recordObject(row);
    if (!info) return [];
    const rows = (Array.isArray(info.media) ? info.media : [info]).map(recordObject);
    const media = rows.map((child) => relativeMedia(child?.uri));
    if (!media.some(Boolean) || media.length > 5000) return [];
    const first = rows[0];
    const title = [info.title, first?.title].find((part) => typeof part === "string" && part.trim());
    return [
      {
        title: typeof title === "string" ? title.slice(0, 1000) : "",
        date: parseDate(info.creation_timestamp) ?? parseDate(first?.creation_timestamp),
        post: canonicalPost(info.url ?? info.link ?? first?.url),
        media,
        prefix,
      },
    ];
  });
}

// 转为标准帖子地址供下载器和本地素材库去重。访问限制由各入口处理。
export function canonicalPostUrl(value) {
  if (typeof value !== "string") return;
  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return;
  }
  const match = /^\/(?:[\w.]+\/)?(p|reels?)\/([\w-]{1,64})\/?$/.exec(url.pathname);
  if (
    url?.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    !["instagram.com", "www.instagram.com", "m.instagram.com"].includes(url.hostname) ||
    !match
  )
    return;
  const type = match[1] === "p" ? "p" : "reel";
  return `https://www.instagram.com/${type}/${match[2]}/`;
}
