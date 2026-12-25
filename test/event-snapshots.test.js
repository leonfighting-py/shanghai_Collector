import test from "node:test";
import assert from "node:assert/strict";
import { readSnapshot, warmSnapshots } from "../src/lib/event-snapshots.js";
import { toShanghaiDayWindow } from "../src/lib/events.js";
import { buildEventWindowWhereSql } from "../src/lib/repository.js";

test("预热以上海日期为界，保留活动顺序和 slug，不把行版本传给客户端", async () => {
  const writes = [];
  const now = new Date("2026-12-31T16:01:00Z");
  const rows = [
    { title: "甲", row_version: "10:5" },
    { title: "乙", row_version: "2:4" },
  ];
  const query = async (sql, args) => {
    if (sql.includes("insert into")) writes.push(args);
    if (sql.includes("delete from")) assert.deepEqual(args, ["2027-01-01"]);
    if (sql.includes("from events")) {
      assert.doesNotMatch(sql, /raw_event_ids/);
      assert.match(sql, /order by start_time, title, id/);
      return { rows };
    }
  };
  await warmSnapshots({
    now, query, columns: "title", where: buildEventWindowWhereSql("$1", "$2"),
    prepare: async events => events.map((e, i) => ({ ...e, slug: "event-" + i })),
  });
  assert.equal(writes.length, 7);
  assert.equal(writes[6][0], "2027-01-07");
  const [day, version, revision, payload] = writes[0];
  assert.equal(revision, "10:5,2:4");
  const result = await readSnapshot(async (sql, args) => {
    assert.match(sql, /xmin::text/);
    assert.deepEqual(args, [day, "2027-01-01T00:00:00+08:00", "2027-01-14T23:59:59+08:00", version]);
    return { rows: [{ payload: JSON.parse(payload) }] };
  }, toShanghaiDayWindow(now), buildEventWindowWhereSql("$2", "$3"));
  assert.deepEqual(result, [{ title: "甲", slug: "event-0" }, { title: "乙", slug: "event-1" }]);
});

test("未命中或格式无效时回退，合法空列表不回退", async () => {
  for (const [rows, expected] of [[[], null], [[{ payload: {} }], null], [[{ payload: [] }], []]]) {
    assert.deepEqual(await readSnapshot(async () => ({ rows }), toShanghaiDayWindow(), "true"), expected);
  }
});
