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
