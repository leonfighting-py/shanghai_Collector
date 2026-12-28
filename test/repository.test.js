import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

import {
  BATCH_WRITE_CHUNK_SIZE,
  DEFAULT_SCHEMA_LOCK_TIMEOUT_MS,
  EVENT_SELECT_COLUMNS,
  EVENT_UPSERT_COLUMNS,
  EVENTS_ADD_COLUMNS_SQL,
  FACET_COLUMNS,
  buildCleanupSql,
  buildEventBatchUpsertParams,
  buildEventBatchUpsertSql,
  buildEventUpsertParams,
  buildEventUpsertSql,
  buildEventWindowWhereSql,
  buildRawEventBatchInsert,
  buildSchemaSql,
  buildSourceConfigBatchUpsert,
  filterEventsForWindow,
  indexRawEventIds,
  normalizeSourceConfig,
  resolveEventRawEventIds,
} from "../src/lib/repository.js";
import { isInDateRange } from "../src/lib/events.js";

test("schema includes source configs, raw events, collection runs, and published events", () => {
  const schema = buildSchemaSql();

  assert.match(schema, /create table if not exists source_configs/);
  assert.match(schema, /create table if not exists collection_runs/);
  assert.match(schema, /create table if not exists raw_events/);
  assert.match(schema, /create table if not exists events/);
  assert.match(schema, /raw_event_ids jsonb/);
  assert.match(schema, /dedupe_provider text/);
});

// 读路径不能拉 raw_event_ids：写入侧把整批采集的 raw id 塞进了每一行 events
// （10-15 那轮 103 行 × 2374 个 uuid = 2.03 MB），跨境传输 33–46 秒，
// 超过 DB_QUERY_TIMEOUT_MS 的 20 秒 → 每轮采集第一步 listEvents 必超时自锁（10-17~10-23 停更 9 天）。
// 去掉这一列后同一查询 1.6 秒 / 69 KB。回归护栏在下面。
test("listEvents 的 SQL 不读取 raw_event_ids", () => {
  const source = readFileSync(new URL("../src/lib/repository.js", import.meta.url), "utf8");
  const start = source.indexOf("export async function listEvents");
  const end = source.indexOf("export async function publishEvents");
  assert.ok(start > -1 && end > start, "定位不到 listEvents");

  const body = source.slice(start, end);
  const queryStart = body.indexOf("const result = await query(");
  assert.ok(queryStart > -1, "listEvents 里的查询语句结构变了，请同步更新这条护栏");

  assert.ok(
    !body.slice(queryStart).includes("raw_event_ids"),
    "listEvents 又把 raw_event_ids 读回来了：单次响应会涨到 2 MB 量级，采集会在 20 秒查询超时上自锁",
  );
});

test("cleanup SQL deletes old event data without removing source configs", () => {  const cleanup = buildCleanupSql({ eventRetentionDays: 60, runRetentionDays: 90 });

  assert.deepEqual(
    cleanup.statements.map((statement) => statement.params),
    [[60], [60], [90], [7]],
  );
  assert.match(cleanup.statements[0].sql, /delete from raw_events/);
  assert.match(cleanup.statements[1].sql, /delete from events/);
  assert.match(cleanup.statements[2].sql, /delete from collection_runs/);
  assert.match(cleanup.statements[3].sql, /delete from event_detail_cache/);
  assert.ok(cleanup.statements.every((statement) => !statement.sql.includes(";")));
  assert.ok(cleanup.statements.every((statement) => !/delete from source_configs/.test(statement.sql)));
});

test("source configs persist parser metadata without functions", () => {
  const config = normalizeSourceConfig({
    name: "猫眼演出",
    url: "https://show.maoyan.com/",
    category: "演出音乐",
    parser: () => [],
  });

  assert.equal(config.source_name, "猫眼演出");
  assert.equal(config.base_url, "https://show.maoyan.com/");
  assert.equal(config.parser_type, "custom");
  assert.equal(config.enabled, true);
  assert.equal(config.notes, "");
});

test("event window SQL keeps only activities that have not ended yet", () => {
  const where = buildEventWindowWhereSql("$1", "$2");

  assert.match(where, /start_time <= \$2/);
  assert.match(where, /coalesce\(end_time, start_time\)/);
  assert.match(where, /Asia\/Shanghai/);
  // 分类回看分支必须已经删干净：它会让已结束的活动继续出现在「未来两周」列表里
  assert.doesNotMatch(where, /category = '展览'/);
  assert.doesNotMatch(where, /category = '高校讲座'/);
  assert.doesNotMatch(where, /interval '60 days'/);
  assert.doesNotMatch(where, /interval '30 days'/);
});

// 回归护栏：replaceWeekEvents 先用读窗口 delete，再由发布口径决定回插。
// 两个口径一旦不一致，落在差集里的行会被删掉且永不再写回。
test("publish predicate matches the read window so long-running events are never dropped", () => {
  const startDate = "2026-06-19";
  const endDate = "2026-07-02";

  // 开口超过 60 天、但仍在展的长期展览 —— 旧实现会先删后不补
  const longExhibition = { ...event("长档期展", "2026-04-01T10:00:00+08:00", "展览") };
  longExhibition.end_time = "2027-11-13T18:00:00+08:00";
  assert.equal(isInDateRange(longExhibition, startDate, endDate), true);

  // 没有 end_time 的已过去活动：按 start 兜底，视为已结束，不进发布口径
  assert.equal(isInDateRange(event("过期刊座", "2026-06-02T10:00:00+08:00", "高校讲座"), startDate, endDate), false);

  // 有 end_time 但已经结束的长档期展览，同样不进发布口径（保留交给 cleanupOldData 的 7 天缓冲）
  const endedExhibition = { ...event("已结束的展", "2026-06-02T10:00:00+08:00", "展览") };
  endedExhibition.end_time = "2026-06-10T18:00:00+08:00";
  assert.equal(isInDateRange(endedExhibition, startDate, endDate), false);

  // 窗口内的活动照常进入
  assert.equal(isInDateRange(event("周末活动", "2026-06-20T10:00:00+08:00", "线下活动"), startDate, endDate), true);
});

test("local event filtering drops activities that already ended", () => {
  const events = [
    event("已结束线下活动", "2026-06-02T10:00:00+08:00", "线下活动"),
    event("周末活动", "2026-06-20T10:00:00+08:00", "线下活动"),
  ];

  const filtered = filterEventsForWindow(events, {
    startDate: "2026-06-19",
    endDate: "2026-07-02",
  });

  assert.deepEqual(
    filtered.map((item) => item.title),
    ["周末活动"],
  );
});

test("local event filtering keeps un-ended exhibitions across the window", () => {
  const ongoing = { ...event("常设展", "2026-06-02T10:00:00+08:00", "展览") };
  ongoing.end_time = "2026-09-30T18:00:00+08:00";
  const events = [ongoing, event("周末活动", "2026-06-20T10:00:00+08:00", "线下活动")];

  const filtered = filterEventsForWindow(events, {
    startDate: "2026-06-19",
    endDate: "2026-07-02",
  });

  assert.deepEqual(
    filtered.map((item) => item.title),
    ["常设展", "周末活动"],
  );
});

function event(title, start_time, category) {
  return {
    title,
    start_time,
    venue: "上海",
    category,
    signup_url: "https://example.com",
    source_name: "Example",
    source_url: "https://example.com",
    dedupe_key: title,
  };
}

// 字段补齐（docs/plans/2026-10-12-event-facets-backfill.md 第 3 节）：
// 加列、读列、写列三处都从 FACET_COLUMNS 派生，少一处就是「写进去了但读不出来」。
test("补齐字段在加列、读、写三处都到位", () => {
  for (const column of FACET_COLUMNS) {
    assert.ok(
      EVENTS_ADD_COLUMNS_SQL.includes(`add column if not exists ${column} `),
      `${column} 缺 add column 语句`,
    );
    assert.ok(EVENT_SELECT_COLUMNS.split(", ").includes(column), `${column} 不在读列里`);
    assert.ok(EVENT_UPSERT_COLUMNS.includes(column), `${column} 不在写列里`);
  }
});

test("写入 SQL 的占位符与参数个数严格对应", () => {
  const sql = buildEventUpsertSql();
  const slots = [...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));
  const params = buildEventUpsertParams({ title: "x" }, ["raw-1"], "rules");

  assert.equal(Math.max(...slots), params.length, "SQL 里最大的 $n 与参数个数不一致");
  assert.equal(new Set(slots).size, params.length, "占位符有重号或缺号");
  assert.equal(params.length, EVENT_UPSERT_COLUMNS.length);
});

test("参数映射：jsonb 序列化，is_free=false 与 0 元都保留", () => {
  const params = buildEventUpsertParams(
    {
      title: "t",
      sources: [{ name: "a", url: "b" }],
      audience: ["亲子"],
      facet_provenance: { price: "jsonld" },
      is_free: false,
      price_min: 0,
      price_max: null,
    },
    [],
    "rules",
  );
  const byColumn = Object.fromEntries(EVENT_UPSERT_COLUMNS.map((column, index) => [column, params[index]]));

  assert.equal(byColumn.sources, JSON.stringify([{ name: "a", url: "b" }]));
  assert.equal(byColumn.audience, JSON.stringify(["亲子"]));
  assert.equal(byColumn.facet_provenance, JSON.stringify({ price: "jsonld" }));
  assert.equal(byColumn.is_free, false);
  assert.equal(byColumn.price_min, 0, "0 元是有效票价，不能当成空值");
  assert.equal(byColumn.price_max, null);
});

test("参数映射：缺字段时给安全默认值", () => {
  const params = buildEventUpsertParams({ title: "t" }, undefined, "rules");
  const byColumn = Object.fromEntries(EVENT_UPSERT_COLUMNS.map((column, index) => [column, params[index]]));

  assert.equal(byColumn.raw_event_ids, "[]");
  assert.equal(byColumn.audience, "[]");
  assert.equal(byColumn.facet_provenance, "{}");
  assert.equal(byColumn.is_free, null);
  assert.equal(byColumn.price_min, null);
});

test("批量写入 events SQL 的 unnest 占位符与参数列数严格对应", () => {
  const sql = buildEventBatchUpsertSql();
  const slots = [...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));

  assert.match(sql, /from unnest\(/i);
  assert.equal(Math.max(...slots), EVENT_UPSERT_COLUMNS.length);
  assert.equal(new Set(slots).size, EVENT_UPSERT_COLUMNS.length);

  const e1 = event("活动一", "2026-06-20T10:00:00+08:00", "展览");
  const e2 = event("活动二", "2026-06-21T10:00:00+08:00", "线下活动");
  const byKey = indexRawEventIds([e1, e2], [101, 102]);
  const params = buildEventBatchUpsertParams([e1, e2], byKey, "rules");

  assert.equal(params.length, EVENT_UPSERT_COLUMNS.length);
  assert.ok(params.every((columnValues) => Array.isArray(columnValues) && columnValues.length === 2));

  const rawIdsColIndex = EVENT_UPSERT_COLUMNS.indexOf("raw_event_ids");
  assert.deepEqual(params[rawIdsColIndex], [JSON.stringify([101]), JSON.stringify([102])]);
});

test("raw_event_ids 防膨胀：传入整批数组时绝不复制到每一行，Map 映射仅关联活动自身 id", () => {
  const e1 = event("展览甲", "2026-06-20T10:00:00+08:00", "展览");
  const e2 = event("展览乙", "2026-06-21T10:00:00+08:00", "展览");
  const hugeBatchIds = Array.from({ length: 2000 }, (_, i) => i + 1);

  // 即使历史调用方直接传了整批 2000 个 id 的数组，也绝不能复制进每一条活动
  assert.deepEqual(resolveEventRawEventIds(e1, hugeBatchIds), []);
  assert.deepEqual(resolveEventRawEventIds({ ...e1, raw_event_ids: [42] }, hugeBatchIds), [42]);

  // 通过 indexRawEventIds 按 dedupe_key 索引后，每条活动只关联属于自己的 id
  const indexed = indexRawEventIds([e1, e1, e2], [10, 11, 20]);
  assert.deepEqual(resolveEventRawEventIds(e1, indexed), [10, 11]);
  assert.deepEqual(resolveEventRawEventIds(e2, indexed), [20]);
  assert.deepEqual(resolveEventRawEventIds(event("未命中", "2026-06-22T10:00:00+08:00", "展览"), indexed), []);
});

test("buildSourceConfigBatchUpsert 与 buildRawEventBatchInsert 生成规范的 unnest 批量 SQL", () => {
  const srcBatch = buildSourceConfigBatchUpsert([
    normalizeSourceConfig({ name: "源A", url: "https://a.test", category: "展览" }),
    normalizeSourceConfig({ name: "源B", url: "https://b.test", category: "演出音乐", enabled: false }),
  ]);
  assert.match(srcBatch.sql, /from unnest\(/i);
  assert.equal(srcBatch.params.length, 7);
  assert.deepEqual(srcBatch.params[0], ["源A", "源B"]);
  assert.deepEqual(srcBatch.params[4], [true, false]);

  const rawBatch = buildRawEventBatchInsert(
    [
      event("完整活动", "2026-06-20T10:00:00+08:00", "展览"),
      { source_name: "缺字段源", source_url: "https://missing.test" },
    ],
    { runId: 99 },
  );
  assert.match(rawBatch.sql, /from unnest\(/i);
  assert.match(rawBatch.sql, /returning id/i);
  assert.equal(rawBatch.params.length, 13);
  assert.equal(rawBatch.params[0], 99);
  assert.deepEqual(rawBatch.params[10], [true, false]);
  assert.deepEqual(rawBatch.params[11], [null, "missing_required_fields"]);
});

test("ensureSchema 进程级缓存 + 默认安全锁超时，且显式 lockTimeoutMs 行为不变", async (t) => {
  const queries = [];
  const transactions = [];
  const originalDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgres://mock-ensure-schema/test";
  t.after(() => {
    if (originalDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDbUrl;
  });

  const mockDbPoolUrl = `mock://db-pool-repo-test-${Date.now()}`;
  globalThis.__repoMockState = { queries, transactions };
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "./db-pool.js" && context.parentURL?.includes("repo-mock=")) {
        return { url: mockDbPoolUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url !== mockDbPoolUrl) return nextLoad(url, context);
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export function getDatabaseConfig() { return { connectionString: process.env.DATABASE_URL }; }
          export async function runQuery(sql, params = []) {
            globalThis.__repoMockState.queries.push({ sql, params });
            if (/from pg_roles/i.test(sql)) return { rows: [], rowCount: 0 };
            if (/insert into raw_events/i.test(sql)) {
              const titles = params[1] || [];
              const base = globalThis.__repoMockState.nextRawId || 1;
              globalThis.__repoMockState.nextRawId = base + titles.length;
              return { rows: titles.map((_, i) => ({ id: base + i })), rowCount: titles.length };
            }
            return { rows: [], rowCount: 0 };
          }
          export async function runTransaction(statements) {
            globalThis.__repoMockState.transactions.push(statements);
            return statements.map(() => ({ rows: [], rowCount: 0 }));
          }
        `,
      };
    },
  });
  t.after(() => {
    hooks.deregister();
    delete globalThis.__repoMockState;
  });

  const repo = await import(`../src/lib/repository.js?repo-mock=${Date.now()}`);
  repo.resetEnsureSchemaCache();

  // 连续 3 次无参调用 ensureSchema：只真正跑 1 次 DDL，且带默认安全 lock_timeout
  await repo.ensureSchema();
  await repo.ensureSchema();
  await repo.ensureSchema();
  assert.equal(transactions.length, 1, "同一进程内重复 ensureSchema() 应命中缓存，不重复加表锁");
  assert.equal(transactions[0][0].sql, `set local lock_timeout = ${DEFAULT_SCHEMA_LOCK_TIMEOUT_MS}`);

  // 显式传 lockTimeoutMs（如 scripts/migrate.mjs）时必须每次实际执行
  await repo.ensureSchema({ lockTimeoutMs: 3000 });
  assert.equal(transactions.length, 2);
  assert.equal(transactions[1][0].sql, "set local lock_timeout = 3000");

  // 批量 upsertSourceConfigs：超过单批上限时自动分批 unnest，并对重复 source_name 去重
  queries.length = 0;
  const totalSources = BATCH_WRITE_CHUNK_SIZE + 5;
  const sources = Array.from({ length: totalSources }, (_, i) => ({
    name: `信源-${i}`,
    url: `https://source-${i}.test`,
    category: "展览",
  }));
  // 额外塞入一条重复 source_name，验证不会触发同批冲突
  sources.push({ name: "信源-0", url: "https://source-0-updated.test", category: "展览" });
  const srcRes = await repo.upsertSourceConfigs(sources);
  assert.deepEqual(srcRes, { upserted: totalSources + 1, dryRun: false });
  assert.equal(queries.length, 2, "305 条去重后的信源应分成 2 批 unnest 执行，而非逐条 305 次");
  assert.equal(queries[0].params[0].length, BATCH_WRITE_CHUNK_SIZE);
  assert.equal(queries[1].params[0].length, 5);
  assert.equal(queries[0].params[2][0], "https://source-0-updated.test", "重复 source_name 应以后者为准");

  // 批量 insertRawEvents：超过单批上限时分批 unnest，保持 rawEventIds 与 inserted 返回值
  queries.length = 0;
  globalThis.__repoMockState.nextRawId = 1000;
  const totalRaw = BATCH_WRITE_CHUNK_SIZE + 7;
  const rawEvents = Array.from({ length: totalRaw }, (_, i) =>
    event(`原始活动-${i}`, "2026-06-20T10:00:00+08:00", "展览"),
  );
  const rawRes = await repo.insertRawEvents(rawEvents, { runId: 77 });
  assert.equal(rawRes.inserted, totalRaw);
  assert.equal(rawRes.dryRun, false);
  assert.equal(rawRes.rawEventIds.length, totalRaw);
  assert.equal(rawRes.rawEventIds[0], 1000);
  assert.equal(rawRes.rawEventIds[totalRaw - 1], 1000 + totalRaw - 1);
  assert.equal(queries.length, 2, "307 条 raw_events 应分成 2 批 unnest 执行，而非 307 次循环");

  // 批量 replaceWeekEvents：事务内 1 条 delete + 2 条 unnest batch upsert，且每条仅写自己的 raw_event_ids
  transactions.length = 0;
  const rawMap = repo.indexRawEventIds(rawEvents, rawRes.rawEventIds);
  const replaceRes = await repo.replaceWeekEvents(rawEvents, {
    week: "2026-06-20T00:00:00+08:00",
    rawEventIds: rawMap,
    dedupeProvider: "rules",
  });
  assert.equal(replaceRes.inserted, totalRaw);
  assert.equal(replaceRes.dryRun, false);
  assert.equal(transactions.length, 1);
  const txStmts = transactions[0];
  assert.equal(txStmts.length, 3, "事务内应只有 1 条 delete + 2 批 unnest upsert");
  assert.match(txStmts[0].sql, /^delete from events/i);
  assert.match(txStmts[1].sql, /from unnest\(/i);
  assert.match(txStmts[2].sql, /from unnest\(/i);
  const rawIdsColIndex = EVENT_UPSERT_COLUMNS.indexOf("raw_event_ids");
  assert.equal(txStmts[1].params[rawIdsColIndex].length, BATCH_WRITE_CHUNK_SIZE);
  assert.equal(txStmts[2].params[rawIdsColIndex].length, 7);
  // 每条活动只包含它自己的 1 个 raw_event_id，而不是整批 307 个
  assert.equal(txStmts[1].params[rawIdsColIndex][0], JSON.stringify([1000]));

  // 验证即使直接传整批数组给 replaceWeekEvents，也不会膨胀复制
  transactions.length = 0;
  await repo.replaceWeekEvents(rawEvents.slice(0, 2), {
    week: "2026-06-20T00:00:00+08:00",
    rawEventIds: rawRes.rawEventIds,
    dedupeProvider: "rules",
  });
  const fallbackRawIds = transactions[0][1].params[rawIdsColIndex];
  assert.deepEqual(fallbackRawIds, ["[]", "[]"]);
});
