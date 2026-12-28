import test from "node:test";
import assert from "node:assert/strict";

import {
  SITE_NAME,
  buildEventJsonLd,
  formatEventAudience,
  formatEventPrice,
  serializeJsonLd,
} from "../src/lib/event-format.js";
import { GET as getLlmsTxt } from "../src/app/llms.txt/route.js";

function sampleEvent(overrides = {}) {
  return {
    slug: "jazz-night-01",
    title: "外滩爵士之夜",
    start_time: "2026-11-20T19:30:00+08:00",
    end_time: "2026-11-20T21:30:00+08:00",
    venue: "Blue Note Shanghai",
    district: "虹口",
    address: "上海市虹口区四川北路867号中信广场3层",
    signup_url: "https://example.com/tickets/1",
    image_url: "https://example.com/cover.jpg",
    summary: "周末爵士四重奏专场",
    is_free: false,
    price_min: 180,
    price_max: 380,
    audience: ["英语友好"],
    ...overrides,
  };
}

test("formatEventPrice: is_free === true 始终显示「免费」", () => {
  assert.equal(formatEventPrice({ is_free: true }), "免费");
  assert.equal(formatEventPrice({ is_free: true, price_min: 0, price_max: 0 }), "免费");
  assert.equal(formatEventPrice({ is_free: true, price_min: 80 }), "免费");
});

test("formatEventPrice: 有效票价数字格式化为单价或区间", () => {
  assert.equal(formatEventPrice({ is_free: false, price_min: 80, price_max: null }), "¥80");
  assert.equal(formatEventPrice({ is_free: false, price_min: null, price_max: 280 }), "¥280");
  assert.equal(formatEventPrice({ is_free: false, price_min: 80, price_max: 80 }), "¥80");
  assert.equal(formatEventPrice({ is_free: false, price_min: 80, price_max: 280 }), "¥80–¥280");
  assert.equal(formatEventPrice({ is_free: null, price_min: "99.5", price_max: "199" }), "¥99.5–¥199");
  assert.equal(formatEventPrice({ is_free: false, price_min: 280, price_max: 80 }), "¥80–¥280");
  assert.equal(formatEventPrice({ is_free: false, price_min: 0, price_max: 120 }), "¥0–¥120");
});

test("formatEventPrice: 缺失或无效票价时不显示不猜", () => {
  assert.equal(formatEventPrice(null), "");
  assert.equal(formatEventPrice({}), "");
  assert.equal(formatEventPrice({ is_free: null, price_min: null, price_max: null }), "");
  assert.equal(formatEventPrice({ is_free: false, price_min: 0, price_max: null }), "");
  assert.equal(formatEventPrice({ is_free: null, price_min: 0, price_max: 0 }), "");
  assert.equal(formatEventPrice({ is_free: false, price_min: -10, price_max: "abc" }), "");
});

test("formatEventAudience: 清洗空值并去重", () => {
  assert.deepEqual(formatEventAudience([" 亲子 ", "学生", "亲子", "", null, 123]), ["亲子", "学生"]);
  assert.deepEqual(formatEventAudience([]), []);
  assert.deepEqual(formatEventAudience(null), []);
});

test("buildEventJsonLd: streetAddress 优先使用 event.address，无则回退 district", () => {
  const withAddress = buildEventJsonLd(sampleEvent(), "https://example.com");
  assert.equal(withAddress.location.address.streetAddress, "上海市虹口区四川北路867号中信广场3层");
  assert.equal(withAddress.location.address.addressLocality, "上海");

  const fallbackDistrict = buildEventJsonLd(sampleEvent({ address: "" }), "https://example.com");
  assert.equal(fallbackDistrict.location.address.streetAddress, "虹口");

  const withoutBoth = buildEventJsonLd(sampleEvent({ address: "", district: "" }), "https://example.com");
  assert.equal(withoutBoth.location.address, undefined);
});

test("buildEventJsonLd: offers 正确补充 price 与 priceCurrency", () => {
  const paid = buildEventJsonLd(sampleEvent({ is_free: false, price_min: 180 }), "https://example.com");
  assert.deepEqual(paid.offers, {
    "@type": "Offer",
    url: "https://example.com/tickets/1",
    price: "180",
    priceCurrency: "CNY",
  });

  const free = buildEventJsonLd(sampleEvent({ is_free: true, price_min: null }), "https://example.com");
  assert.deepEqual(free.offers, {
    "@type": "Offer",
    url: "https://example.com/tickets/1",
    price: "0",
    priceCurrency: "CNY",
  });

  const unknown = buildEventJsonLd(
    sampleEvent({ is_free: null, price_min: null, price_max: null }),
    "https://example.com",
  );
  assert.deepEqual(unknown.offers, {
    "@type": "Offer",
    url: "https://example.com/tickets/1",
  });

  const unsafeSignup = buildEventJsonLd(sampleEvent({ signup_url: "javascript:alert(1)" }), "https://example.com");
  assert.equal(unsafeSignup.offers, undefined);
});

test("serializeJsonLd: 转义 < 为 \\u003c 防止 </script> XSS 注入，且保持合法 JSON", () => {
  const malicious = buildEventJsonLd(
    sampleEvent({
      title: "展览 </script><script>alert(1)</script>",
      summary: "简介 <!-- test -->",
    }),
    "https://example.com",
  );
  const serialized = serializeJsonLd(malicious);
  assert.equal(serialized.includes("<"), false);
  assert.equal(serialized.includes("</script>"), false);
  assert.ok(serialized.includes("\\u003c/script>"));
  assert.deepEqual(JSON.parse(serialized), malicious);
});

test("llms.txt: 品牌名、分类名、窗口口径与期刊归档说明保持最新", async () => {
  const response = getLlmsTxt();
  const body = await response.text();
  assert.ok(body.startsWith(`# ${SITE_NAME}\n`));
  assert.ok(body.includes("- AI聚会："));
  assert.equal(body.includes("- AI 聚会："), false);
  assert.equal(body.includes("60 天"), false);
  assert.equal(body.includes("30 天"), false);
  assert.ok(body.includes("展示所有未结束且在未来 14 天窗口内的活动（含进行中的长期展览）"));
  assert.ok(body.includes("/issues"));
  assert.ok(body.includes("/issue/{date}/poster.png"));
});
