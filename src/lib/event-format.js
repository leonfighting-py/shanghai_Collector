// 活动详情与列表共用的纯格式化 helper：票价、人群标签、JSON-LD 构造与 XSS 转义。
// 纯函数、无副作用，方便客户端组件、服务端页面与单元测试共用。

import { safeExternalUrl } from "./events.js";

export const SITE_NAME = "上海城市生活雷达";

function toValidPrice(value) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") {
    return null;
  }
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function formatPriceValue(amount) {
  return Number.isInteger(amount) ? String(amount) : String(Number(amount.toFixed(2)));
}

/**
 * 格式化活动票价：
 * - 仅当 is_free === true 显示「免费」
 * - 否则若 price_min / price_max 为有效正数显示「¥80」或「¥80–¥280」
 * - 都无时不猜，返回空串
 */
export function formatEventPrice(event) {
  if (!event || typeof event !== "object") return "";
  if (event.is_free === true) return "免费";

  const min = toValidPrice(event.price_min);
  const max = toValidPrice(event.price_max);
  if (min === null && max === null) return "";

  if (min !== null && max !== null) {
    const low = Math.min(min, max);
    const high = Math.max(min, max);
    if (high === 0) return "";
    if (low === high) return `¥${formatPriceValue(low)}`;
    return `¥${formatPriceValue(low)}–¥${formatPriceValue(high)}`;
  }

  const single = min !== null ? min : max;
  if (single === 0) return "";
  return `¥${formatPriceValue(single)}`;
}

/** 归一化人群标签数组，过滤空项并去重 */
export function formatEventAudience(audience) {
  if (!Array.isArray(audience)) return [];
  const seen = new Set();
  const labels = [];
  for (const item of audience) {
    if (typeof item !== "string") continue;
    const text = item.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    labels.push(text);
  }
  return labels;
}

function usableCover(url) {
  const text = String(url || "").trim();
  return /^https?:\/\//i.test(text) ? text : "";
}

/** 构造详情页 Schema.org Event JSON-LD，只放真实存在的字段，不猜测缺失值 */
export function buildEventJsonLd(event, base) {
  const url = `${base}/e/${event.slug}`;
  const cover = usableCover(event.image_url);
  const streetAddress = String(event.address || "").trim() || String(event.district || "").trim();
  const signupUrl = safeExternalUrl(event.signup_url);

  let offers;
  if (signupUrl !== "#") {
    offers = { "@type": "Offer", url: signupUrl };
    if (event.is_free === true) {
      offers.price = "0";
      offers.priceCurrency = "CNY";
    } else {
      const min = toValidPrice(event.price_min);
      const max = toValidPrice(event.price_max);
      if (min !== null && (min > 0 || (max !== null && max > 0))) {
        offers.price = formatPriceValue(min);
        offers.priceCurrency = "CNY";
      }
    }
  }

  return {
    "@context": "https://schema.org",
    "@type": "Event",
    name: event.title,
    startDate: event.start_time,
    ...(event.end_time ? { endDate: event.end_time } : {}),
    eventStatus: "https://schema.org/EventScheduled",
    eventAttendanceMode: "https://schema.org/OfflineEventAttendanceMode",
    location: {
      "@type": "Place",
      name: event.venue,
      ...(streetAddress
        ? {
            address: {
              "@type": "PostalAddress",
              addressLocality: "上海",
              streetAddress,
            },
          }
        : {}),
    },
    ...(cover ? { image: [cover] } : {}),
    ...(event.summary ? { description: event.summary } : {}),
    url,
    ...(offers ? { offers } : {}),
  };
}

/** 安全序列化 JSON-LD：转义 `<` 为 `\u003c`，防止标题或简介里出现 `</script>` 注入 */
export function serializeJsonLd(data) {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}
