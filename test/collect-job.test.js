import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

test("采集发布后生成期刊快照并完成运行", async (t) => {
  delete process.env.DATABASE_URL;
  delete process.env.OFFSHORE_EVENTS_FILE;
  process.env.LLM_ENRICHMENT_ENABLED = "false";
  process.env.LLM_CATEGORY_FILTER_ENABLED = "false";
  process.env.LLM_FACETS_ENABLED = "false";
  t.mock.method(globalThis, "fetch", async () => new Response(""));

  const event = {
    title: "上海城市摄影特展",
    start_time: new Date(Date.now() + 86_400_000).toISOString(),
    venue: "上海博物馆东馆",
    category: "展览",
    signup_url: "https://example.test/exhibition",
    source_name: "测试信源",
    source_url: "https://example.test/events",
    image_url: "https://example.test/cover.jpg",
  };
  const collectorUrl = new URL("../src/lib/collector.js", import.meta.url).href;
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url !== collectorUrl) return nextLoad(url, context);
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const LAND_SOURCES = [{ name: "测试信源" }];
          export const SOURCE_SEEDS = LAND_SOURCES;
          export async function collectEventsFromSources() {
            return { events: [${JSON.stringify(event)}], collectedCount: 1, failures: [] };
          }
        `,
      };
    },
  });
  t.after(() => hooks.deregister());

  const { runCollectJob } = await import("../src/lib/collect-job.js");
  const result = await runCollectJob();

  assert.equal(result.published_inserted, 1);
  assert.deepEqual(result.issue_snapshot, { saved: false, dryRun: true });
  assert.equal(result.run_status, "success");
});

test("采集发布时按活动归属 rawEventIds，不把整批 rawEventIds 数组全量传给每条活动", async (t) => {
  delete process.env.DATABASE_URL;
  delete process.env.OFFSHORE_EVENTS_FILE;
  process.env.LLM_ENRICHMENT_ENABLED = "false";
  process.env.LLM_CATEGORY_FILTER_ENABLED = "false";
  process.env.LLM_FACETS_ENABLED = "false";
  t.mock.method(globalThis, "fetch", async () => new Response(""));

  const start = new Date(Date.now() + 86_400_000).toISOString();
  const events = [
    {
      title: "上海建筑双年展",
      start_time: start,
      venue: "上海当代艺术博物馆",
      category: "展览",
      signup_url: "https://example.test/ex-1",
      source_name: "测试信源",
      source_url: "https://example.test/events",
      image_url: "https://example.test/1.jpg",
    },
    {
      title: "上海交响乐团周末音乐会",
      start_time: start,
      venue: "捷豹上海交响音乐厅",
      category: "演出音乐",
      signup_url: "https://example.test/ex-2",
      source_name: "测试信源",
      source_url: "https://example.test/events",
      image_url: "https://example.test/2.jpg",
    },
  ];

  let capturedPublishOpts;
  globalThis.__collectJobTestState = {
    capturePublish: (opts) => {
      capturedPublishOpts = opts;
    },
  };

  const suffix = Date.now();
  const mockCollectorUrl = `mock://collector-job-test-${suffix}`;
  const mockRepositoryUrl = `mock://repository-job-test-${suffix}`;
  const eventsUrl = new URL("../src/lib/events.js", import.meta.url).href;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.includes(`raw-id-map=${suffix}`)) {
        if (specifier === "./collector.js") return { url: mockCollectorUrl, shortCircuit: true };
        if (specifier === "./repository.js") return { url: mockRepositoryUrl, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === mockCollectorUrl) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            export const LAND_SOURCES = [{ name: "测试信源" }];
            export const SOURCE_SEEDS = LAND_SOURCES;
            export async function collectEventsFromSources() {
              const evs = ${JSON.stringify(events)};
              return { events: evs, rawEvents: evs, collectedCount: evs.length, failures: [] };
            }
          `,
        };
      }
      if (url === mockRepositoryUrl) {
        return {
          format: "module",
          shortCircuit: true,
          source: `
            import { buildDedupeKey } from ${JSON.stringify(eventsUrl)};
            export function indexRawEventIds(rawEvents, rawEventIds) {
              const map = new Map();
              for (let i = 0; i < rawEvents.length; i += 1) {
                map.set(rawEvents[i].dedupe_key || buildDedupeKey(rawEvents[i]), [rawEventIds[i]]);
              }
              return map;
            }
            export async function listEvents() { return []; }
            export async function upsertSourceConfigs() { return { upserted: 1, dryRun: false }; }
            export async function startCollectionRun() { return { id: 10, dryRun: false }; }
            export async function insertRawEvents(evs) {
              return { inserted: evs.length, dryRun: false, rawEventIds: [501, 502] };
            }
            export async function publishEvents(evs, opts) {
              globalThis.__collectJobTestState.capturePublish(opts);
              return { inserted: evs.length, dryRun: false };
            }
            export async function finishCollectionRun() { return { dryRun: false }; }
            export async function readDetailCache() { return new Map(); }
            export async function writeDetailCache() { return { written: 0, dryRun: false }; }
          `,
        };
      }
      return nextLoad(url, context);
    },
  });
  t.after(() => {
    hooks.deregister();
    delete globalThis.__collectJobTestState;
  });

  const { runCollectJob } = await import(`../src/lib/collect-job.js?raw-id-map=${suffix}`);
  const result = await runCollectJob();

  assert.equal(result.published_inserted, 2);
  assert.ok(capturedPublishOpts.rawEventIds instanceof Map, "publishEvents 应收到按 dedupe_key 索引的 Map");
  assert.equal(capturedPublishOpts.rawEventIds.size, 2);
  for (const ids of capturedPublishOpts.rawEventIds.values()) {
    assert.equal(ids.length, 1, "每条活动只应关联自身的 raw_event_id");
  }
});
