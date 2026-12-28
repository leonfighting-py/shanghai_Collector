import express from "express";
import pg from "pg";

import { CATEGORIES, toShanghaiDayWindow } from "../src/lib/events.js";
import { dedupeEvents } from "../src/lib/dedupe.js";

// 公开响应 DTO：不泄漏 raw_event_ids 等内部字段（与 src/app/api/events/route.js 保持一致）
const PUBLIC_FIELDS = [
  "title",
  "start_time",
  "end_time",
  "venue",
  "category",
  "subcategory",
  "district",
  "signup_url",
  "source_name",
  "source_url",
  "sources",
  "summary",
  "image_url",
  // slug 是派生字段（filterPublishableEvents 里算的），但它要进 URL 与提醒记录，
  // 所以必须出现在对外的 DTO 里
  "slug",
  // 字段补齐（docs/plans/2026-10-12-event-facets-backfill.md）：抓不到就是 null，不猜
  "address",
  "price_min",
  "price_max",
  "is_free",
  "audience",
];

// 与 src/lib/event-snapshots.js 的 VERSION 保持一致
const SNAPSHOT_VERSION = 1;
// 表 / schema / 只读权限尚未就绪时降级回原查询（兼容滚动部署与旧库）
const SNAPSHOT_UNAVAILABLE_CODES = new Set(["42P01", "3F000", "42501"]);

function toPublicEvent(event) {
  const publicEvent = {};
  for (const field of PUBLIC_FIELDS) {
    if (event[field] !== undefined) publicEvent[field] = event[field];
  }
  // 封面图只接受绝对 http(s)。
  // 采集到的部分图是相对路径（高校源的 /_upload/...、../../images/...），
  // Web 端由 src/lib/image-url.js 的 isUsableImage() 在前端过滤，
  // 小程序侧没有这层逻辑且 <image> 必然加载失败，所以在服务端统一置空，
  // 前端走无图样式，避免裂图闪烁（这是与 Web DTO 的有意差异）。
  if (!isUsableImageUrl(publicEvent.image_url)) publicEvent.image_url = null;
  return publicEvent;
}

function isUsableImageUrl(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url.trim());
}

function databaseSsl(connectionString) {
  if (
    connectionString.includes("render.com") ||
    connectionString.includes("supabase.co") ||
    connectionString.includes("pooler.supabase.com")
  ) {
    return { rejectUnauthorized: false };
  }
  return undefined;
}

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: databaseSsl(process.env.DATABASE_URL || ""),
  max: 5,
  connectionTimeoutMillis: 8000,
  idleTimeoutMillis: 10000,
  query_timeout: 20000,
});
// 空闲连接被对端断开时不要让进程崩掉（pg-pool 不会替我们兜这个）
pool.on("error", (error) => console.error("pool idle error:", error));

function toIso(value) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNullableNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function rowToEvent(row) {
  return {
    ...row,
    start_time: toIso(row.start_time),
    end_time: row.end_time ? toIso(row.end_time) : null,
    // pg 把 numeric 读成字符串；null 要留成 null（Number(null) 会变 0，等于凭空说「免费」）
    price_min: toNullableNumber(row.price_min),
    price_max: toNullableNumber(row.price_max),
  };
}

// 与 src/lib/repository.js 的 buildEventWindowWhereSql 保持一致：
// 只出「未结束」的活动（结束日 >= 今天，按上海日期比较），不再做分类回看。
// 改这里请同步改 src/lib/repository.js，两处必须一致，否则 Web 与小程序看到的集合不同。
function buildEventWindowWhereSql(startParam, endParam) {
  return `(
    start_time <= ${endParam}
    and (coalesce(end_time, start_time) at time zone 'Asia/Shanghai')::date
        >= (${startParam}::timestamptz at time zone 'Asia/Shanghai')::date
  )`;
}

async function listEvents({ week, category, search } = {}, queryFn = (sql, params) => pool.query(sql, params)) {
  const { startDate, endDate } = toShanghaiDayWindow(week || new Date());

  // 与 src/lib/repository.js 一致：SQL 在去重之前执行 category/search 过滤，
  // 绝不从已合并快照派生筛选结果；仅无过滤条件时优先读取预计算快照。
  if (!category && !search) {
    try {
      const cached = await readSnapshot(queryFn, { startDate, endDate });
      if (cached) return cached;
    } catch (error) {
      if (!error || !SNAPSHOT_UNAVAILABLE_CODES.has(error.code)) throw error;
      console.warn("[events] snapshot unavailable", error.code);
    }
  }

  const params = [`${startDate}T00:00:00+08:00`, `${endDate}T23:59:59+08:00`];
  const filters = [buildEventWindowWhereSql("$1", "$2")];

  if (category) {
    params.push(category);
    filters.push(`category = $${params.length}`);
  }

  if (search) {
    params.push(`%${search}%`);
    filters.push(`(title ilike $${params.length} or venue ilike $${params.length} or summary ilike $${params.length})`);
  }

  const result = await queryFn(
    `
      select title, start_time, end_time, venue, category, signup_url, source_name,
             source_url, dedupe_key, sources, summary, image_url,
             district, address, price_min, price_max, is_free, audience
      from events
      where ${filters.join(" and ")}
      order by start_time asc, title asc, id asc
    `,
    params,
  );

  // 读路径复用规则去重（过滤不可发布条目 + 合并软重复），与 Next.js 版行为一致
  const { events } = await dedupeEvents(result.rows.map(rowToEvent));
  return events;
}

// 与 src/lib/event-snapshots.js 的 readSnapshot 语义一致：
// 在数据库内按顺序比对窗口内每行的 id:xmin，命中则直接拿预计算去重后的整批 JSON。
async function readSnapshot(queryFn, { startDate, endDate }) {
  const where = buildEventWindowWhereSql("$2", "$3");
  const result = await queryFn(
    `
      select payload from collector_cache.windows
      where anchor = $1::date and format_version = $4 and revision = (
        select string_agg(id::text || ':' || xmin::text, ',' order by start_time, title, id)
        from events where ${where}
      )
    `,
    [startDate, `${startDate}T00:00:00+08:00`, `${endDate}T23:59:59+08:00`, SNAPSHOT_VERSION],
  );
  const events = result.rows[0]?.payload;
  return Array.isArray(events) ? events : null;
}

function validateParams({ week, category, search }) {
  if (week && !/^\d{4}-\d{2}-\d{2}$/.test(week)) return "week must be YYYY-MM-DD";
  if (category && !CATEGORIES.includes(category)) {
    return `category must be one of: ${CATEGORIES.join(", ")}`;
  }
  if (search && search.length > 100) return "search must be at most 100 characters";
  return null;
}

const app = express();
app.disable("x-powered-by");

app.get("/api/events", async (req, res) => {
  const params = {
    week: req.query.week || undefined,
    category: req.query.category || undefined,
    search: req.query.search || undefined,
  };

  const invalid = validateParams(params);
  if (invalid) {
    res.status(400).json({ error: invalid });
    return;
  }

  try {
    const events = await listEvents(params);
    // 数据每两日更新，公共读路径允许网关短缓存
    res.set("Cache-Control", "public, max-age=3600, stale-while-revalidate=21600");
    res.json({
      events: events.map(toPublicEvent),
      count: events.length,
      generated_at: new Date().toISOString(),
    });
  } catch (error) {
    console.error("listEvents failed:", error);
    res.status(500).json({ error: "internal error" });
  }
});

// 按 slug 取单条（与云函数 action: "get" 语义一致：slug 为派生字段，只能在当前窗口内查找）
app.get("/api/events/:slug", async (req, res) => {
  const slug = typeof req.params.slug === "string" ? req.params.slug.trim() : "";
  if (!slug) {
    res.status(400).json({ error: "slug required" });
    return;
  }

  try {
    const events = await listEvents({});
    const found = events.map(toPublicEvent).find((item) => item.slug === slug);
    if (!found) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.set("Cache-Control", "public, max-age=3600, stale-while-revalidate=21600");
    res.json({ event: found });
  } catch (error) {
    console.error("getEventBySlug failed:", error);
    res.status(500).json({ error: "internal error" });
  }
});

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("select 1");
    res.json({ status: "ok" });
  } catch (error) {
    console.error("health check failed:", error);
    res.status(503).json({ status: "unhealthy" });
  }
});

app.get("/", (req, res) => {
  res.json({
    name: "shanghai-weekly-events cloudrun service",
    endpoints: ["/api/events", "/api/events/:slug", "/api/health"],
  });
});

// 兜底诊断路由：任何未匹配的路径都会回显「实际收到的 path / 请求头 / 本容器标识」。
// 用途：callContainer 报 404 时，用来区分两种完全不同的故障——
//   a) 看到下面这段 JSON  → 请求确实到达了 events-api 容器，只是 path 不对
//      （常见于网关保留了服务名前缀，实际 path 变成 /events-api/api/events）
//   b) 仍是 Express 默认的 "Cannot GET /xxx" HTML → 线上跑的根本不是本文件
//      （多半是新版本没发布为线上版本，或服务名指到了别的服务）
// 注意：必须在所有业务路由之后注册。
app.use((req, res) => {
  console.warn(
    "[404] not matched:",
    req.method,
    req.originalUrl,
    "X-WX-SERVICE=" + (req.get("X-WX-SERVICE") || "-"),
  );
  res.status(404).json({
    error: "not found",
    served_by: "shanghai-weekly-events cloudrun service",
    method: req.method,
    path: req.path,
    original_url: req.originalUrl,
    received_service_header: req.get("X-WX-SERVICE") || null,
    endpoints: ["/api/events", "/api/events/:slug", "/api/health"],
  });
});

const port = Number(process.env.PORT || 80);
app.listen(port, () => {
  console.log(`cloudrun service listening on port ${port}`);
});
