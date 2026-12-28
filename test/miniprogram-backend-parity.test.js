import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { formatEventAudience, formatEventPrice } from "../src/lib/event-format.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const requireFromRoot = createRequire(import.meta.url);
const eventsFn = requireFromRoot(path.join(root, "miniprogram/cloudfunctions/events/index.js"));
const fnInternals = eventsFn._internals;

function extractArray(source, name) {
  const match = source.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`));
  assert.ok(match, `没有找到 ${name}`);
  return new Function(`return [${match[1]}]`)();
}

test("Web API、云函数、CloudRun 三端 PUBLIC_FIELDS 完全一致（含新增字段）", () => {
  const webFields = extractArray(read("src/app/api/events/route.js"), "PUBLIC_FIELDS");
  const cloudfnFields = extractArray(read("miniprogram/cloudfunctions/events/index.js"), "PUBLIC_FIELDS");
  const cloudrunFields = extractArray(read("cloudrun/server.js"), "PUBLIC_FIELDS");

  assert.deepEqual(cloudfnFields, webFields);
  assert.deepEqual(cloudrunFields, webFields);
  for (const field of ["district", "address", "price_min", "price_max", "is_free", "audience"]) {
    assert.ok(webFields.includes(field), `缺少字段 ${field}`);
  }
});

test("云函数与 CloudRun 的 SQL 字段、决胜排序与快照读取保持对齐", () => {
  for (const rel of ["miniprogram/cloudfunctions/events/index.js", "cloudrun/server.js"]) {
    const source = read(rel);
    const selectMatch = source.match(/select ([\s\S]*?) from events/);
    assert.ok(selectMatch, `${rel} 缺少 events select`);
    for (const col of ["district", "address", "price_min", "price_max", "is_free", "audience"]) {
      assert.match(selectMatch[1], new RegExp(`\\b${col}\\b`), `${rel} select 缺少 ${col}`);
    }
    assert.match(source, /order by start_time asc, title asc, id asc/, `${rel} 缺少 id asc 决胜排序`);
    assert.match(source, /collector_cache\.windows/, `${rel} 缺少预计算快照查询`);
    assert.match(source, /SNAPSHOT_VERSION\s*=\s*1/, `${rel} 快照版本号需为 1`);
    for (const code of ["42P01", "3F000", "42501"]) {
      assert.ok(source.includes(code), `${rel} 缺少快照降级错误码 ${code}`);
    }
  }
});

test("CloudRun 连接池防御配置与 GET /api/events/:slug 路由齐备", () => {
  const source = read("cloudrun/server.js");
  assert.match(source, /pool\.on\("error"/);
  assert.match(source, /connectionTimeoutMillis/);
  assert.match(source, /idleTimeoutMillis/);
  assert.match(source, /query_timeout/);
  assert.match(source, /app\.get\("\/api\/events\/:slug"/);
});

test("toNullableNumber 与 rowToEvent：numeric 字符串转有限数字，null/空串保持 null 绝不变 0", () => {
  assert.equal(fnInternals.toNullableNumber("80"), 80);
  assert.equal(fnInternals.toNullableNumber("128.50"), 128.5);
  assert.equal(fnInternals.toNullableNumber("0"), 0);
  assert.equal(fnInternals.toNullableNumber(0), 0);
  assert.equal(fnInternals.toNullableNumber(null), null);
  assert.equal(fnInternals.toNullableNumber(undefined), null);
  assert.equal(fnInternals.toNullableNumber(""), null);
  assert.equal(fnInternals.toNullableNumber("NaN"), null);

  const event = fnInternals.rowToEvent({
    title: "测试展览活动",
    start_time: new Date("2026-12-28T02:00:00.000Z"),
    end_time: null,
    price_min: "60",
    price_max: null,
    is_free: false,
    district: "黄浦",
    address: "上海市黄浦区人民大道201号",
    audience: ["艺术爱好者"],
  });
  assert.equal(event.start_time, "2026-12-28T02:00:00.000Z");
  assert.equal(event.end_time, null);
  assert.equal(event.price_min, 60);
  assert.equal(event.price_max, null);
  assert.equal(event.is_free, false);
  assert.equal(event.district, "黄浦");
  assert.equal(event.address, "上海市黄浦区人民大道201号");
  assert.deepEqual(event.audience, ["艺术爱好者"]);
});

test("toPublicEvent：保留扩展字段并过滤非法封面图与内部字段", () => {
  const dto = fnInternals.toPublicEvent({
    title: "上海博物馆特展",
    start_time: "2026-12-28T02:00:00.000Z",
    end_time: null,
    venue: "上海博物馆",
    category: "展览",
    subcategory: "文物历史",
    district: "黄浦",
    address: "上海市黄浦区人民大道201号",
    price_min: null,
    price_max: null,
    is_free: true,
    audience: ["文化历史"],
    signup_url: "https://example.com/signup",
    source_name: "上博官网",
    source_url: "https://example.com/event",
    sources: [],
    summary: "简介",
    image_url: "/relative/path.jpg",
    slug: "sh-museum-1",
    dedupe_key: "internal-key",
    raw_event_ids: [1, 2],
  });

  assert.equal(dto.district, "黄浦");
  assert.equal(dto.address, "上海市黄浦区人民大道201号");
  assert.equal(dto.price_min, null);
  assert.equal(dto.price_max, null);
  assert.equal(dto.is_free, true);
  assert.deepEqual(dto.audience, ["文化历史"]);
  assert.equal(dto.image_url, null);
  assert.equal("dedupe_key" in dto, false);
  assert.equal("raw_event_ids" in dto, false);
});

test("云函数 listEvents：无筛选时命中快照直接返回，有筛选时跳过快照直查 events", async () => {
  const lib = await fnInternals.loadLib();
  const snapshotEvents = [{ title: "快照活动标题", slug: "snap-1", price_min: 50, price_max: 120 }];

  const hitCalls = [];
  const hitResult = await fnInternals.listEvents(lib, { week: "2026-12-28" }, async (sql, params) => {
    hitCalls.push({ sql, params });
    assert.match(sql, /collector_cache\.windows/);
    assert.deepEqual(params, [
      "2026-12-28",
      "2026-12-28T00:00:00+08:00",
      "2027-01-10T23:59:59+08:00",
      1,
    ]);
    return { rows: [{ payload: snapshotEvents }] };
  });
  assert.equal(hitCalls.length, 1);
  assert.deepEqual(hitResult, snapshotEvents);

  const filteredCalls = [];
  await fnInternals.listEvents(lib, { week: "2026-12-28", category: "展览" }, async (sql, params) => {
    filteredCalls.push({ sql, params });
    return { rows: [] };
  });
  assert.equal(filteredCalls.length, 1);
  assert.doesNotMatch(filteredCalls[0].sql, /collector_cache\.windows/);
  assert.match(filteredCalls[0].sql, /order by start_time asc, title asc, id asc/);
});

test("云函数 listEvents：快照表缺失或无权限（42P01/3F000/42501）时优雅降级，其它错误继续抛出", async () => {
  const lib = await fnInternals.loadLib();

  for (const code of ["42P01", "3F000", "42501"]) {
    const calls = [];
    const events = await fnInternals.listEvents(lib, { week: "2026-12-28" }, async (sql) => {
      calls.push(sql);
      if (sql.includes("collector_cache.windows")) {
        throw Object.assign(new Error("unavailable"), { code });
      }
      return {
        rows: [
          {
            title: "上海交响乐团新年音乐会",
            start_time: "2026-12-28T11:30:00.000Z",
            end_time: null,
            venue: "上海交响音乐厅",
            category: "演出音乐",
            signup_url: "https://example.com/1",
            source_name: "上交官网",
            source_url: "https://example.com/1",
            dedupe_key: "k1",
            sources: [],
            summary: "",
            image_url: null,
            district: "徐汇",
            address: "上海市徐汇区复兴中路1380号",
            price_min: "180",
            price_max: "680",
            is_free: false,
            audience: [],
          },
        ],
      };
    });
    assert.equal(calls.length, 2, `错误码 ${code} 应降级执行原查询`);
    assert.equal(events.length, 1);
    assert.equal(events[0].price_min, 180);
    assert.equal(events[0].price_max, 680);
    assert.equal(events[0].address, "上海市徐汇区复兴中路1380号");
  }

  await assert.rejects(
    () =>
      fnInternals.listEvents(lib, { week: "2026-12-28" }, async () => {
        throw Object.assign(new Error("connection lost"), { code: "08006" });
      }),
    /connection lost/,
  );
});

test("小程序前端：home.js 缓存 windowWidth 不在滚动中重复调 getWindowInfo，detail 页展示完整扩展字段", () => {
  const homeSource = read("miniprogram/pages/home/home.js");
  assert.match(homeSource, /this\.windowWidth\s*=\s*info\.windowWidth/);
  const scrollMatch = homeSource.match(/onPageScroll\([^)]*\)\s*\{([\s\S]*?)\n\s*\},/);
  assert.ok(scrollMatch, "未找到 onPageScroll");
  assert.doesNotMatch(scrollMatch[1], /getWindowInfo/, "onPageScroll 不应每次同步调用 wx.getWindowInfo");
  assert.match(scrollMatch[1], /this\.windowWidth/);

  const detailJs = read("miniprogram/pages/detail/detail.js");
  const detailWxml = read("miniprogram/pages/detail/detail.wxml");
  assert.match(detailJs, /onCopyAddress/);
  assert.match(detailJs, /is_free === true/);
  assert.match(detailWxml, /bindtap="onCopyAddress"/);
  assert.match(detailWxml, /event\.district/);
  assert.match(detailWxml, /priceLabel/);
  assert.match(detailWxml, /audienceList/);
});

test("小程序 detail.js 的票价与人群标签格式化与 Web 端 src/lib/event-format.js 行为完全一致", () => {
  const detailJs = read("miniprogram/pages/detail/detail.js");
  let pageConfig = null;
  const stubRequire = (spec) => {
    if (spec.endsWith("agenda.js")) {
      return { isMultiDay: () => false, dotDate: () => "", startDay: () => "", endDay: () => "", spanDays: () => 1 };
    }
    if (spec.endsWith("registration.js")) {
      return { resolveRegistration: () => ({ type: "web", name: "" }) };
    }
    if (spec.endsWith("favorites.js")) {
      return { isFavorite: () => false };
    }
    if (spec.endsWith("format.js")) {
      return { eventPeriod: () => "12月28日 周一 19:30", eventDate: () => "", eventTime: () => "" };
    }
    return {};
  };

  vm.runInNewContext(detailJs, {
    require: stubRequire,
    Page: (cfg) => {
      pageConfig = cfg;
    },
    wx: {
      setNavigationBarTitle: () => {},
      setClipboardData: () => {},
      showToast: () => {},
    },
  });
  assert.ok(pageConfig && typeof pageConfig.applyEvent === "function");

  const runApply = (event) => {
    let state = null;
    const ctx = {
      setData(patch) {
        state = patch;
      },
    };
    pageConfig.applyEvent.call(ctx, {
      title: "测试活动标题",
      start_time: "2026-12-28T11:30:00.000Z",
      signup_url: "https://example.com",
      ...event,
    });
    return state;
  };

  const priceCases = [
    { is_free: true, price_min: null, price_max: null },
    { is_free: true, price_min: 0, price_max: 0 },
    { is_free: false, price_min: 0, price_max: null },
    { is_free: false, price_min: 0, price_max: 0 },
    { is_free: null, price_min: 0, price_max: 120 },
    { is_free: false, price_min: false, price_max: true },
    { is_free: false, price_min: 80, price_max: 80 },
    { is_free: false, price_min: 280, price_max: 80 },
    { is_free: false, price_min: 99.5, price_max: null },
    { is_free: null, price_min: null, price_max: null },
  ];

  for (const sample of priceCases) {
    const out = runApply(sample);
    assert.equal(out.priceLabel, formatEventPrice(sample), `票价口径不一致: ${JSON.stringify(sample)}`);
  }

  const audienceInput = ["  亲子 ", "艺术爱好者", "亲子", "", "   ", 123, null, "艺术爱好者 "];
  const out = runApply({ audience: audienceInput, address: "  上海市黄浦区人民大道201号  " });
  assert.deepEqual([...out.audienceList], formatEventAudience(audienceInput));
  assert.deepEqual([...out.audienceList], ["亲子", "艺术爱好者"]);
  assert.equal(out.address, "上海市黄浦区人民大道201号");
});
