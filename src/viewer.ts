// SPDX-FileCopyrightText: 2026 liuxiongbiao
// SPDX-License-Identifier: Apache-2.0

// 从帖子可见界面与内嵌元数据读取轮播，按位置核对数量和完整性。
import type { Locator, Page } from "playwright-core";
import { errors } from "playwright-core";
import type { Media, PostLink } from "./media.ts";
import { isMediaUrl, readEmbeddedAlbum } from "./media.ts";

// 页面上当前可见的轮播项，包含媒体、判重用的键及按钮查找范围。
interface Slide {
  item: Media;
  key: string;
  position?: number;
  total: number | null;
  scope: { selector: string; index: number };
}

// 读取到的有序媒体清单，以及无法确认完整时给界面的说明。
export interface Album {
  items: { position: number; media: Media }[];
  expectedTotal?: number;
  incomplete?: string;
  publishedAt?: number | string;
}

type Embedded = ReturnType<typeof readEmbeddedAlbum>;
type VisibleAlbum = Album & { conflictingTotals: boolean };

// 这段函数在浏览器页面中运行。根据实际可见面积，从仍留在页面中的相邻项里找出当前轮播项。
function displayedSlide({
  previousKey,
  shortcode,
  videoOnly,
  includeUnloaded = false,
}: {
  previousKey: string | null;
  shortcode: string;
  videoOnly: boolean;
  includeUnloaded?: boolean;
}): Slide | null {
  const mainSelector = 'main, [role="main"]';
  const articleSelector = 'article, [role="article"]';
  const slideSelector = 'li, [role="listitem"], [aria-posinset], [aria-roledescription="slide"]';
  const visible = (element: Element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility === "visible";
  };
  const primary =
    Array.from(document.querySelectorAll(mainSelector)).find(visible) ??
    Array.from(document.querySelectorAll(articleSelector)).find(visible);
  if (!primary) return null;

  // 先排除小图和指向其他帖的推荐内容，再从同一展示区域中找主媒体。
  const media = Array.from(
    primary.querySelectorAll<HTMLImageElement | HTMLVideoElement>(videoOnly ? "video" : "video, img"),
  ).filter((element) => {
    const rect = element.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 120 || !visible(element)) return false;
    const link = element.closest<HTMLAnchorElement>("a[href]");
    const otherPost = link && /\/(?:p|reel|reels)\/([\w-]+)(?:\/|$)/.exec(link.pathname);
    return !otherPost || otherPost[1] === shortcode;
  });
  const lead = media[0];
  if (!lead) return null;

  const article = lead.closest(articleSelector);
  const scope = article ?? primary;
  const firstSlot = lead.closest(slideSelector);
  const track = firstSlot?.parentElement;
  const gallery = track && scope.contains(track) ? track : scope;
  const elements = media.filter((element) => gallery.contains(element));
  const leadTop = lead.getBoundingClientRect().top;
  let selected: HTMLImageElement | HTMLVideoElement | undefined;
  let largestArea = 0;
  // 从可视窗口和父容器的裁剪边界计算可见面积，取实际展示面积最大的媒体。
  for (const element of elements) {
    const rect = element.getBoundingClientRect();
    if (!article && gallery === scope && Math.abs(rect.top - leadTop) > 60) continue;

    let left = Math.max(0, rect.left);
    let top = Math.max(0, rect.top);
    let right = Math.min(innerWidth, rect.right);
    let bottom = Math.min(innerHeight, rect.bottom);
    for (let parent = element.parentElement; parent && parent !== scope; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      const bounds = parent.getBoundingClientRect();
      if (/^(hidden|clip|auto|scroll)$/.test(style.overflowX)) {
        left = Math.max(left, bounds.left);
        right = Math.min(right, bounds.right);
      }
      if (/^(hidden|clip|auto|scroll)$/.test(style.overflowY)) {
        top = Math.max(top, bounds.top);
        bottom = Math.min(bottom, bounds.bottom);
      }
    }

    const visibleWidth = right - left;
    const visibleHeight = bottom - top;
    if (visibleWidth < rect.width * 0.7 || visibleHeight < Math.min(120, rect.height * 0.5)) continue;
    const area = visibleWidth * visibleHeight;
    if (area > largestArea || (area === largestArea && element instanceof HTMLVideoElement)) {
      largestArea = area;
      selected = element;
    }
  }

  if (!selected) return null;
  const kind = selected instanceof HTMLVideoElement ? "video" : "image";
  const activeSource = selected.currentSrc || selected.src;
  const source =
    kind === "video"
      ? [
          activeSource,
          selected.src,
          ...Array.from(selected.querySelectorAll<HTMLSourceElement>("source[src]"), (element) => element.src),
        ].find((url) => url.startsWith("https://"))
      : activeSource;
  if (
    !includeUnloaded &&
    selected instanceof HTMLImageElement &&
    (!source || !selected.complete || !selected.naturalWidth)
  )
    return null;

  // 从无障碍属性或页面位置取得索引，并和媒体类型、地址一起组成翻页判定键。
  const parentSlide = selected.closest(slideSelector);
  const slot = parentSlide && scope.contains(parentSlide) ? parentSlide : null;
  const positionHint = slot?.getAttribute("aria-posinset");
  const position =
    positionHint ??
    (slot?.parentElement ? Array.from(slot.parentElement.children).indexOf(slot) : elements.indexOf(selected));
  const caption = slot?.getAttribute("aria-label") ?? "";
  const pagination = /\b(\d+)\s*(?:of|\/)\s*(\d+)\b/i.exec(caption);
  const index = Number(positionHint ?? pagination?.[1]);
  const originalPosition = Number.isSafeInteger(index) && index > 0 ? index : undefined;
  const totalHint = Number(slot?.getAttribute("aria-setsize") ?? pagination?.[2]);
  const key = JSON.stringify([originalPosition ?? position, kind, activeSource]);
  if (key === previousKey) return null;
  const selector = article ? articleSelector : mainSelector;

  return {
    item: kind === "video" ? { kind, url: source } : { kind, url: source ?? "" },
    key,
    position: originalPosition,
    total: Number.isSafeInteger(totalHint) && totalHint > 1 ? totalHint : null,
    scope: { selector, index: Array.from(document.querySelectorAll(selector)).indexOf(scope) },
  };
}

// 等待当前项加载完成或翻页生效，再把浏览器里的媒体信息读回 Node.js。
async function waitForSlide(
  page: Page,
  post: PostLink,
  previousKey: string | null = null,
  timeout = previousKey === null ? 15_000 : 7_000,
): Promise<Slide> {
  const handle = await page.waitForFunction(
    displayedSlide,
    { previousKey, shortcode: post.shortcode, videoOnly: isReel(post.url) || isReel(page.url()) },
    { timeout },
  );
  try {
    const slide = await handle.jsonValue();
    if (!slide) throw new Error("帖子未显示可读取的照片或视频。");
    return slide;
  } finally {
    await handle.dispose();
  }
}

// 兼容按钮和按钮内图标携带名称的页面结构，查找范围限定在当前帖。
function carouselButton(scope: Locator, labels: string[]): Locator {
  const accessibleName = new RegExp(`^(?:${labels.join("|")})$`, "i");
  const icon = `svg:is(${labels.map((label) => `[aria-label=${JSON.stringify(label)} i]`).join(",")})`;
  return scope
    .getByRole("button", { name: accessibleName })
    .or(scope.locator(`button:has(${icon}), [role="button"]:has(${icon})`))
    .filter({ visible: true })
    .first();
}

// 只有可见且启用的按钮才能推动轮播。
async function available(button: Locator): Promise<boolean> {
  return (await button.isVisible()) && (await button.isEnabled());
}

// 限制回退和前进的步数，避免异常页面让任务无限循环。
const MAX_SLIDES = 64;
const countConflict = "轮播的数量标记不一致，无法确认轮播是否完整。";

// 内嵌数组提供顺序。轮播总数需要数量字段或页面标记支持，不能用数组长度代替。
function embeddedAlbum(embedded: Embedded, visible?: VisibleAlbum): Album | undefined {
  const { items: media, isCarousel, conflictingTotals } = embedded;
  if (!media) return;
  const total = isCarousel ? embedded.total : 1;
  const rendered = new Map(visible?.items.map(({ position, media }) => [position, media]));
  const items = media.slice(0, MAX_SLIDES).map((item, index) => {
    const position = index + 1;
    const candidate = rendered.get(position);
    // 只用同一位置的有效视频地址来补播放器数据，保留元数据中的媒体 ID。
    if (
      item.kind === "video" &&
      !item.url &&
      candidate?.url &&
      candidate.kind === "video" &&
      isMediaUrl(candidate.url)
    ) {
      return { position, media: { ...item, url: candidate.url } };
    }
    return { position, media: item };
  });
  let incomplete: string | undefined;
  if (conflictingTotals || (total !== null && media.length > total)) incomplete = countConflict;
  else if ((total ?? media.length) > MAX_SLIDES) incomplete = "轮播超出本次读取上限。";
  else if (total === null) incomplete = `无法确认轮播是否完整。已识别 ${items.length} 项。`;
  else if (items.length < total) incomplete = `轮播标明共有 ${total} 项，本次识别了 ${items.length} 项。`;
  return {
    items,
    expectedTotal: total !== null && total >= media.length && total <= MAX_SLIDES ? total : undefined,
    incomplete,
  };
}

function isReel(url: string): boolean {
  return /^\/reels?\//.test(URL.parse(url)?.pathname ?? "");
}

// JSON 未提供日期时，读取原帖链接、页面元数据或原帖区域中可明确归属的时间。
async function displayedPublicationTime(
  page: Page,
  post: PostLink,
  scope?: Slide["scope"],
): Promise<Album["publishedAt"]> {
  const candidates = await page
    .evaluate(
      ({ shortcode, scope }) => {
        const matchesPost = (link: HTMLAnchorElement | null) => {
          const match = link && /^\/(?:[\w.]+\/)?(?:p|reels?)\/([\w-]+)\/?$/.exec(link.pathname);
          return link?.origin === location.origin && match?.[1] === shortcode;
        };
        const timeValue = (time: HTMLTimeElement) =>
          (time.getAttribute("datetime") ?? time.textContent ?? "").trim();
        const postDate = Array.from(
          document.querySelectorAll<HTMLTimeElement>(
            'main time, [role="main"] time, article time, [role="article"] time',
          ),
        )
          .filter((time) => matchesPost(time.closest<HTMLAnchorElement>("a[href]")))
          .map(timeValue);
        const meta = Array.from(
          document.querySelectorAll<HTMLMetaElement>(
            'meta[property="article:published_time"], meta[itemprop="datePublished"]',
          ),
        );

        // 没有日期链接时，把查找范围收窄到已经识别的原帖或唯一的正文区域。
        const articleSelector = 'article, [role="article"]';
        const main = document.querySelector('main, [role="main"]');
        const articles = Array.from((main ?? document).querySelectorAll(articleSelector)).filter(
          (article) => !article.parentElement?.closest(articleSelector) && !article.closest("aside"),
        );
        const linkedArticles = articles.filter((article) =>
          Array.from(article.querySelectorAll<HTMLAnchorElement>("a[href]")).some(matchesPost),
        );
        const scopeElement = scope && document.querySelectorAll(scope.selector)[scope.index];
        const scopedArticle = scopeElement?.matches(articleSelector) ? scopeElement : undefined;
        const identifiedArticle = linkedArticles.length === 1 ? linkedArticles[0] : scopedArticle;
        const root = identifiedArticle ?? (articles.length <= 1 ? (articles[0] ?? main) : null);
        const outsidePost =
          'a[href], aside, nav, li, [role="listitem"], [role="comment"], [data-comment-id], [aria-label*="comment" i], [aria-label*="评论"], [aria-label*="留言"]';
        const bodyTimes = Array.from(root?.querySelectorAll<HTMLTimeElement>("time") ?? []).filter((time) => {
          const context = time.closest(outsidePost);
          const article = time.closest(articleSelector);
          return (!article || article === root) && !(context && root?.contains(context));
        });
        const declared = bodyTimes.filter((time) => time.matches('[itemprop~="datePublished"]'));
        const standaloneDates = [
          ...new Set((declared.length ? declared : bodyTimes).map(timeValue).filter(Boolean)),
        ];
        return [
          ...postDate,
          ...meta.map((tag) => tag.content),
          ...(standaloneDates.length === 1 ? standaloneDates : []),
        ];
      },
      { shortcode: post.shortcode, scope },
    )
    .catch(() => []);
  for (const candidate of candidates) {
    const value = candidate.trim();
    const date = /^\d{4}-\d{2}-\d{2}/.exec(value)?.[0];
    if (!date) continue;
    const calendar = new Date(`${date}T00:00:00Z`);
    if (!Number.isFinite(calendar.getTime()) || !calendar.toISOString().startsWith(date)) continue;
    if (value === date) return date;
    if (!/T\d{2}:\d{2}.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) continue;
    const time = Date.parse(value);
    if (Number.isFinite(time)) return time;
  }
}

// 先核对页面上的数量标记。数量未知或地址不全时，再翻页确认媒体和位置。
export async function readAlbum(
  page: Page,
  post: PostLink,
  responseMetadata: () => Promise<string[]>,
): Promise<Album | undefined> {
  const scripts = page.locator('script[type="application/json"]');
  const videoOnly = isReel(post.url) || isReel(page.url());
  const metadata = async (total: number | null) => {
    const result = readEmbeddedAlbum(
      [...(await scripts.allTextContents()), ...(await responseMetadata())],
      post.shortcode,
      total,
    );
    // Reel 的独立图片数据可能只是封面。确认类型后才把它作为可保存的视频条目。
    if (videoOnly && result.items?.every((item) => item.kind === "image")) {
      result.items = undefined;
    }
    return result;
  };
  const withDate = async (
    album: Album,
    publishedAt?: Album["publishedAt"],
    scope?: Slide["scope"],
  ): Promise<Album> => ({
    ...album,
    publishedAt: publishedAt ?? (await displayedPublicationTime(page, post, scope)),
  });
  // 即使首图仍在加载，布局中已有的数量标记也应参与核对。
  const hint = await page.evaluate(displayedSlide, {
    previousKey: null,
    shortcode: post.shortcode,
    videoOnly,
    includeUnloaded: true,
  });
  const initial = await metadata(hint?.total ?? null);
  const candidate = embeddedAlbum(initial);
  const ready = candidate?.items.every(({ media }) => media.url);
  if (candidate && ready && !candidate.incomplete) return withDate(candidate, initial.publishedAt, hint?.scope);

  const first = await waitForSlide(page, post, null, ready ? 1_500 : undefined).catch((error: unknown) => {
    if (!(error instanceof errors.TimeoutError)) throw error;
    return undefined;
  });
  const total = Math.max(hint?.total ?? 0, first?.total ?? 0) || null;
  const embedded = await metadata(total);
  embedded.conflictingTotals ||=
    initial.conflictingTotals || Boolean(hint?.total && first?.total && hint.total !== first.total);
  const publishedAt = embedded.publishedAt ?? initial.publishedAt;
  const refreshed = embeddedAlbum(embedded);
  if (!first) return refreshed && withDate(refreshed, publishedAt, hint?.scope);
  if (refreshed && !refreshed.incomplete && refreshed.items.every(({ media }) => media.url))
    return withDate(refreshed, publishedAt, first.scope);

  const visible = await readVisibleAlbum(page, post, first, embedded);
  const latest = await metadata(visible.expectedTotal ?? embedded.total);
  if (visible.conflictingTotals || latest.conflictingTotals) {
    return withDate({ ...visible, incomplete: countConflict }, latest.publishedAt ?? publishedAt, first.scope);
  }
  // 页面读到更多位置或确认有缺口时，保留实际位置，避免较短的内嵌数组覆盖它。
  const known = latest.items;
  const useKnown =
    known &&
    known.length >= (visible.items.at(-1)?.position ?? 0) &&
    (visible.expectedTotal === undefined || known.length === visible.expectedTotal);
  const album = (useKnown && embeddedAlbum(latest, visible)) || visible;
  return withDate(album, latest.publishedAt ?? publishedAt, first.scope);
}

async function readVisibleAlbum(
  page: Page,
  post: PostLink,
  first: Slide,
  embedded: Embedded,
): Promise<VisibleAlbum> {
  const scope = page.locator(first.scope.selector).nth(first.scope.index);
  const next = carouselButton(scope, [
    "Next",
    "Next slide",
    "Next photo",
    "Next image",
    "下一张",
    "下一張",
    "下一页",
    "下一頁",
    "下一项",
    "下一項",
    "下一个",
    "下一個",
  ]);
  const previous = carouselButton(scope, [
    "Previous",
    "Previous slide",
    "Previous photo",
    "Previous image",
    "上一张",
    "上一張",
    "上一页",
    "上一頁",
    "上一项",
    "上一項",
    "上一个",
    "上一個",
  ]);

  // 链接打开时可能停在轮播中间。先返回第一项，才能按原帖顺序保存。
  let current = first;
  const rewinding = new Set<string>();
  while (await available(previous)) {
    if (rewinding.has(current.key) || rewinding.size === MAX_SLIDES) {
      throw new Error("无法确认轮播起点，请重新打开帖子首页后再试。");
    }
    rewinding.add(current.key);
    await previous.click({ timeout: 5_000 });
    current = await waitForSlide(page, post, current.key);
  }

  const items: Album["items"] = [];
  // 记录读过的项以识别回环，有可信总数时用它确认是否已经读完。
  const seen = new Set<string>();
  let expectedTotal = embedded.total ?? current.total;
  let conflictingTotals = embedded.conflictingTotals;
  const finish = (incomplete?: string): VisibleAlbum => ({
    items,
    expectedTotal:
      expectedTotal !== null && expectedTotal <= MAX_SLIDES && expectedTotal >= (items.at(-1)?.position ?? 0)
        ? expectedTotal
        : undefined,
    conflictingTotals,
    incomplete,
  });
  const missing = () => `轮播标明共有 ${expectedTotal} 项，页面读取了 ${items.length} 项。`;
  while (items.length < MAX_SLIDES) {
    if (seen.has(current.key)) return finish("轮播回到了已读取的位置。");
    seen.add(current.key);
    if (current.total !== null) {
      conflictingTotals ||= expectedTotal !== null && expectedTotal !== current.total;
      expectedTotal = Math.max(expectedTotal ?? 0, current.total);
    }
    // 页面提供明确位置时沿用它，避免在第 1 项跳到第 3 项时把后者误编号为第 2 项。
    const lastPosition = items.at(-1)?.position ?? 0;
    const position = current.position ?? lastPosition + 1;
    if (position <= lastPosition || position > MAX_SLIDES) {
      if (items.length === 0) throw new Error("无法确认轮播中的原帖位置。");
      return finish("轮播的位置标记不一致，无法确认剩余项目。");
    }
    conflictingTotals ||= expectedTotal !== null && position > expectedTotal;
    items.push({ position, media: current.item });

    try {
      // 按钮消失只能说明无法继续翻页。已识别为轮播却缺少总数时，需要返回完整性提示。
      if (!(await available(next))) {
        if (expectedTotal !== null) return finish(items.length === expectedTotal ? undefined : missing());
        if (embedded.isCarousel || position > 1 || rewinding.size > 0) {
          return finish(`无法确认轮播是否完整。页面读取了 ${items.length} 项。`);
        }
        return finish();
      }
      await next.click({ timeout: 5_000 });
      current = await waitForSlide(page, post, current.key);
    } catch {
      return finish("下一项未能加载。可以刷新帖子后重试。");
    }
  }

  return finish("轮播读取未结束。");
}
