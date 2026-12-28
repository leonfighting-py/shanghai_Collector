import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// remind-sender 的时间换算跑在云函数里（CommonJS），这里复制到临时 CJS 目录直接测。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "remind-sender-"));
fs.writeFileSync(path.join(workdir, "package.json"), JSON.stringify({ type: "commonjs" }));
fs.copyFileSync(
  path.join(root, "miniprogram/cloudfunctions/remind-sender/lib/schedule.js"),
  path.join(workdir, "schedule.js"),
);
fs.copyFileSync(
  path.join(root, "miniprogram/cloudfunctions/remind-sender/lib/policy.js"),
  path.join(workdir, "policy.js"),
);
const requireCjs = createRequire(path.join(workdir, "probe.cjs"));
const schedule = requireCjs(path.join(workdir, "schedule.js"));
const policy = requireCjs(path.join(workdir, "policy.js"));

test.after(() => fs.rmSync(workdir, { recursive: true, force: true }));

test("shanghaiIso 与入库格式一致：YYYY-MM-DDTHH:mm:ss+08:00", () => {
  // 2026-12-04T10:00:00+08:00 == 2026-12-04T02:00:00Z
  const ms = new Date("2026-12-04T02:00:00Z").getTime();
  assert.equal(schedule.shanghaiIso(ms), "2026-12-04T10:00:00+08:00");
});

test("同一形状的 ISO 串可以直接比大小（查询靠这个）", () => {
  const earlier = schedule.shanghaiIso(new Date("2026-12-04T02:00:00Z").getTime());
  const later = schedule.shanghaiIso(new Date("2026-12-04T03:00:00Z").getTime());
  assert.ok(earlier < later);
  // 换成 UTC 的 Z 串就会错 8 小时，这里守一下：必须是 +08:00 结尾
  assert.ok(earlier.endsWith("+08:00"));
});

test("shiftDays：提前一天落在前一天 10:00", () => {
  assert.equal(schedule.shiftDays("2026-12-05", -1), "2026-12-04T10:00:00+08:00");
  assert.equal(schedule.shiftDays("2026-12-31", 3), "2027-01-03T10:00:00+08:00");
  assert.equal(schedule.shiftDays("2026-12-01", -1), "2026-11-30T10:00:00+08:00");
});

test("shiftDays 遇到坏日期返回 null，不抛错", () => {
  assert.equal(schedule.shiftDays("", -1), null);
  assert.equal(schedule.shiftDays("2026/12/05", -1), null);
});

test("提醒小时与小程序端规则一致（都是 10:00）", () => {
  const appSource = fs.readFileSync(path.join(root, "miniprogram/utils/reminders.js"), "utf8");
  assert.match(appSource, /REMIND_HOUR = 10/);
  assert.equal(schedule.REMIND_HOUR, 10);
});

test("clipThing 截到 20 字符", () => {
  const long = "一二三四五六七八九十一二三四五六七八九十一二三四五";
  assert.equal(schedule.clipThing(long).length, 20);
  assert.equal(schedule.clipThing("短"), "短");
});

test("永久性失败错误码直接标 sent: true，不浪费重试", () => {
  for (const errCode of [43101, 47003, 40003, 40037, 41030]) {
    assert.equal(policy.isPermanentSendError({ errCode, errMsg: "rejected" }), true);
    const decision = policy.buildFailurePatch({ _id: "1" }, { errCode, errMsg: "rejected" });
    assert.equal(decision.giveUp, true);
    assert.equal(decision.permanent, true);
    assert.equal(decision.patch.sent, true);
    assert.equal(decision.patch.permanent_failure, true);
  }
});

test("临时异常累加 retry_count：小于 3 次不标 sent: true，第 3 次才放弃", () => {
  const transient = { errCode: -1, errMsg: "system busy" };
  assert.equal(policy.isPermanentSendError(transient), false);

  const first = policy.buildFailurePatch({ _id: "1" }, transient);
  assert.equal(first.giveUp, false);
  assert.equal(first.retryCount, 1);
  assert.equal(first.patch.retry_count, 1);
  assert.equal("sent" in first.patch, false);

  const second = policy.buildFailurePatch({ _id: "1", retry_count: 1 }, transient);
  assert.equal(second.giveUp, false);
  assert.equal(second.retryCount, 2);
  assert.equal(second.patch.retry_count, 2);
  assert.equal("sent" in second.patch, false);

  const third = policy.buildFailurePatch({ _id: "1", retry_count: 2 }, transient);
  assert.equal(third.giveUp, true);
  assert.equal(third.retryCount, 3);
  assert.equal(third.patch.retry_count, 3);
  assert.equal(third.patch.sent, true);
});

test("buildEventMap：合法返回建索引 Map，异常或 error 字段直接抛错", () => {
  const map = policy.buildEventMap({
    events: [
      { slug: "a-1", title: "活动 A" },
      { slug: "b-2", title: "活动 B" },
    ],
  });
  assert.equal(map.size, 2);
  assert.equal(map.get("a-1").title, "活动 A");

  assert.throws(() => policy.buildEventMap({ error: "internal error", statusCode: 500 }));
  assert.throws(() => policy.buildEventMap(null));
  assert.throws(() => policy.buildEventMap({}));
});

test("cleanupCutoffIso：按上海时区准确回推 30 天", () => {
  const now = new Date("2026-12-31T10:00:00+08:00").getTime();
  assert.equal(policy.cleanupCutoffIso(now, 30), "2026-12-01T10:00:00+08:00");
});

test("processPendingBatches：多页拉取只调一次 events，按 _id 游标翻页并受 MAX_PER_RUN 限制", async () => {
  const records = Array.from({ length: 125 }, (_, i) => ({
    _id: `r-${String(i + 1).padStart(3, "0")}`,
    slug: "ev-1",
  }));
  let loadEventsCalls = 0;
  const cursors = [];
  const processedIds = [];

  const result = await policy.processPendingBatches({
    batchSize: 50,
    maxPerRun: 110,
    async fetchBatch({ cursor, limit }) {
      cursors.push({ cursor, limit });
      const filtered = cursor ? records.filter((r) => r._id > cursor) : records;
      return filtered.slice(0, limit);
    },
    async loadEvents() {
      loadEventsCalls += 1;
      return { events: [{ slug: "ev-1", title: "演出" }] };
    },
    async processItem(item, eventMap) {
      processedIds.push(item._id);
      assert.equal(eventMap.get("ev-1").title, "演出");
      return "sent";
    },
    async cleanupExpired() {
      return 7;
    },
  });

  assert.equal(loadEventsCalls, 1);
  assert.deepEqual(cursors, [
    { cursor: null, limit: 50 },
    { cursor: "r-050", limit: 50 },
    { cursor: "r-100", limit: 10 },
  ]);
  assert.equal(processedIds.length, 110);
  assert.equal(result.ok, true);
  assert.equal(result.checked, 110);
  assert.equal(result.sent, 110);
  assert.equal(result.cleaned, 7);
});

test("processPendingBatches：events 拉取失败时中止本轮，绝不把提醒误标为 activity-gone", async () => {
  let processed = 0;
  let cleaned = 0;
  const warnings = [];

  const result = await policy.processPendingBatches({
    async fetchBatch() {
      return [{ _id: "r-1", slug: "ev-1" }];
    },
    async loadEvents() {
      return { error: "internal error", statusCode: 500 };
    },
    async processItem() {
      processed += 1;
      return "skipped";
    },
    async cleanupExpired() {
      cleaned += 1;
      return 0;
    },
    onWarn: (...args) => warnings.push(args),
  });

  assert.equal(result.ok, false);
  assert.equal(result.aborted, true);
  assert.equal(processed, 0);
  assert.equal(cleaned, 0);
  assert.ok(warnings.length > 0);
});

test("processPendingBatches：无待发提醒不调 events，清理失败不影响主流程", async () => {
  let loadEventsCalls = 0;
  let cleanupCalls = 0;

  const result = await policy.processPendingBatches({
    async fetchBatch() {
      return [];
    },
    async loadEvents() {
      loadEventsCalls += 1;
      return { events: [] };
    },
    async processItem() {
      return "sent";
    },
    async cleanupExpired() {
      cleanupCalls += 1;
      throw new Error("cleanup boom");
    },
  });

  assert.equal(loadEventsCalls, 0);
  assert.equal(cleanupCalls, 1);
  assert.equal(result.ok, true);
  assert.equal(result.checked, 0);
  assert.equal(result.cleaned, 0);
});

test("processPendingBatches：reminders 集合不存在时静默返回 checked: 0", async () => {
  const result = await policy.processPendingBatches({
    async fetchBatch() {
      throw Object.assign(new Error("collection not exists"), { errMsg: "collection not exists" });
    },
    async loadEvents() {
      throw new Error("should not be called");
    },
    async processItem() {
      throw new Error("should not be called");
    },
  });

  assert.deepEqual(result, { ok: true, checked: 0 });
});
