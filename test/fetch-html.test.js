import test from "node:test";
import assert from "node:assert/strict";

import {
  decodeHtmlBytes,
  defaultFetchHtml,
  defaultFetchJson,
  fetchWithRetry,
  parseContentTypeCharset,
} from "../src/lib/fetch-html.js";

const noopSleep = async () => {};
const okResponse = () => ({ ok: true, status: 200, text: async () => "ok" });
const statusResponse = (status) => ({ ok: status >= 200 && status < 300, status, text: async () => "body" });

function sequencedFetch(responses) {
  let i = 0;
  const calls = [];
  const fetchImpl = async () => {
    calls.push(i);
    const item = responses[Math.min(i, responses.length - 1)];
    i += 1;
    if (typeof item === "function") return item();
    if (item instanceof Error) throw item;
    return item;
  };
  return { fetchImpl, calls };
}

test("retry: succeeds on the second attempt after a transient 503", async () => {
  const { fetchImpl, calls } = sequencedFetch([statusResponse(503), okResponse()]);
  const response = await fetchWithRetry("https://example.test", { fetchImpl, sleepImpl: noopSleep });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
});

test("retry: a stable 503 exhausts retries then returns the last response (caller judges ok)", async () => {
  const { fetchImpl, calls } = sequencedFetch([statusResponse(503)]);
  const response = await fetchWithRetry("https://example.test", { fetchImpl, retries: 2, sleepImpl: noopSleep });
  assert.equal(response.status, 503);
  assert.equal(calls.length, 3, "初试 + 2 次重试");
});

test("retry: 404 is not retried (stable client error) and returns immediately", async () => {
  const { fetchImpl, calls } = sequencedFetch([statusResponse(404)]);
  const response = await fetchWithRetry("https://example.test", { fetchImpl, sleepImpl: noopSleep });
  assert.equal(response.status, 404);
  assert.equal(calls.length, 1, "4xx 不应重试");
});

test("retry: 429 is treated as retryable", async () => {
  const { fetchImpl, calls } = sequencedFetch([statusResponse(429), okResponse()]);
  const response = await fetchWithRetry("https://example.test", { fetchImpl, sleepImpl: noopSleep });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
});

test("retry: network error (TypeError) is retried then succeeds", async () => {
  const { fetchImpl, calls } = sequencedFetch([new TypeError("fetch failed"), okResponse()]);
  const response = await fetchWithRetry("https://example.test", { fetchImpl, sleepImpl: noopSleep });
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
});

test("retry: non-retryable thrown error is not retried", async () => {
  const { fetchImpl, calls } = sequencedFetch([new Error("boom")]);
  await assert.rejects(
    () => fetchWithRetry("https://example.test", { fetchImpl, sleepImpl: noopSleep }),
    (error) => /boom/.test(error.message),
  );
  assert.equal(calls.length, 1);
});

// 2026-10-16 实测的形态：第 1 次尝试卡满 undici 的连接超时（10s）才失败，而超时 signal 若在
// 重试循环外只建一个、被三次尝试共享，第 2 次尝试刚起步就撞上它（报 TimeoutError，不可重试），
// 第 3 次根本没机会跑 —— 「重试 3 次」实际退化成 1 次多。这里用 120ms/150ms 的小时间尺度复现。
function slowAttemptFetch(records) {
  return (url, options) =>
    new Promise((resolve, reject) => {
      const attempt = records.length + 1;
      records.push({ signal: options.signal, abortedAtEntry: Boolean(options.signal?.aborted) });
      const onAbort = () => reject(options.signal.reason ?? new DOMException("aborted", "AbortError"));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      setTimeout(() => {
        options.signal?.removeEventListener("abort", onAbort);
        if (attempt === 1) {
          const error = new TypeError("fetch failed");
          error.cause = { code: "UND_ERR_CONNECT_TIMEOUT" };
          reject(error);
          return;
        }
        resolve(okResponse());
      }, 120);
    });
}

test("retry: 每次尝试各拿一份超时预算，不共享一个倒计时", async () => {
  const records = [];
  const response = await fetchWithRetry("https://example.test", {
    fetchImpl: slowAttemptFetch(records),
    retries: 1,
    timeoutMs: 150,
    sleepImpl: noopSleep,
  });

  assert.equal(response.status, 200, "第 2 次尝试在 150ms 预算内跑完（120ms）应当成功");
  assert.equal(records.length, 2, "连接超时（TypeError）应当重试");
  assert.notEqual(records[0].signal, records[1].signal, "两次尝试必须是各自新建的 signal");
  assert.deepEqual(
    records.map((item) => item.abortedAtEntry),
    [false, false],
    "每次尝试开始时预算都不该已被消耗",
  );
});

test("defaultFetchHtml: 重试时不复用同一个 AbortSignal", async () => {
  const signals = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    signals.push(options.signal);
    if (signals.length === 1) throw new TypeError("fetch failed");
    return new Response("<title>ok</title>", { headers: { "content-type": "text/html;charset=utf-8" } });
  };
  try {
    const html = await defaultFetchHtml("https://example.test/lecture");
    assert.equal(html.includes("ok"), true);
    assert.equal(signals.length, 2, "首个网络错误应当重试");
    assert.notEqual(signals[0], signals[1]);
    assert.equal(signals[1].aborted, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 「西安交通大学」的 GBK 字节。UTF-8 解会得到 ������ͨ��ѧ —— 2026-10-11 线上
// 西交讲座源的标题就是这个形状（Node 的 response.text() 只按 UTF-8 解）。
const GBK_SAMPLE = Uint8Array.from([206, 247, 176, 178, 189, 187, 205, 168, 180, 243, 209, 167]);
const EXPECTED = "西安交通大学";

test("charset: 从 Content-Type 提取 charset（带引号 / 大小写 / 无 charset）", () => {
  assert.equal(parseContentTypeCharset("text/html;charset=gbk"), "gbk");
  assert.equal(parseContentTypeCharset('text/html; charset="GB2312"'), "gb2312");
  assert.equal(parseContentTypeCharset("text/html; charset=UTF-8"), "utf-8");
  assert.equal(parseContentTypeCharset("text/html"), "");
  assert.equal(parseContentTypeCharset(null), "");
});

test("charset: 响应头声明优先于页内 meta（西交大页面 meta 写的是 UTF-8，是错的）", () => {
  const html = Buffer.concat([
    Buffer.from('<html><head><meta charset="UTF-8"><title>'),
    Buffer.from(GBK_SAMPLE),
    Buffer.from("</title></head></html>"),
  ]);

  assert.equal(decodeHtmlBytes(new Uint8Array(html), "text/html;charset=gbk").includes(EXPECTED), true);
  // 对照组：忽略响应头、只信 meta 就会解成乱码 —— 这正是修之前的行为
  assert.equal(decodeHtmlBytes(new Uint8Array(html), "").includes(EXPECTED), false);
});

test("charset: 响应头没声明时按页内 meta 解", () => {
  const html = Buffer.concat([
    Buffer.from('<html><head><meta http-equiv="Content-Type" content="text/html; charset=gbk"><title>'),
    Buffer.from(GBK_SAMPLE),
  ]);

  assert.equal(decodeHtmlBytes(new Uint8Array(html), "text/html").includes(EXPECTED), true);
});

test("charset: 任何地方都没声明时按 UTF-8 解", () => {
  const utf8 = new TextEncoder().encode(`<html><title>${EXPECTED}</title></html>`);
  assert.equal(decodeHtmlBytes(utf8, "text/html").includes(EXPECTED), true);
});

test("charset: 认不出的编码标签退回 UTF-8，不抛错", () => {
  const utf8 = new TextEncoder().encode(EXPECTED);
  assert.equal(decodeHtmlBytes(utf8, "text/html;charset=x-nonsense-enc"), EXPECTED);
});

test("defaultFetchHtml: 按声明编码返回文本（不是 UTF-8 硬解）", async () => {
  const body = Buffer.concat([Buffer.from("<title>"), Buffer.from(GBK_SAMPLE), Buffer.from("</title>")]);
  const originalFetch = globalThis.fetch;
  const requested = [];
  globalThis.fetch = async (url) => {
    requested.push(url);
    return new Response(body, { headers: { "content-type": "text/html;charset=gbk" } });
  };
  try {
    const html = await defaultFetchHtml("https://example.test/lecture");
    assert.equal(requested.length, 1);
    assert.equal(html.includes(EXPECTED), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("signal: 同时传外部 signal 与 timeoutMs 时合并中止，外部中止立即取消请求且不重试", async () => {
  const controller = new AbortController();
  let calls = 0;
  let seenSignal;

  const fetchImpl = (_url, options) =>
    new Promise((_resolve, reject) => {
      calls += 1;
      seenSignal = options.signal;
      options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
    });

  const startedAt = Date.now();
  setTimeout(() => controller.abort(new Error("source timed out")), 30);

  await assert.rejects(
    () =>
      fetchWithRetry("https://example.test/slow", {
        fetchImpl,
        retries: 2,
        timeoutMs: 5_000,
        signal: controller.signal,
      }),
    /source timed out/,
  );

  assert.equal(calls, 1, "外部 signal 中止后不应继续重试");
  assert.equal(seenSignal.aborted, true);
  assert.ok(Date.now() - startedAt < 500, "外部中止应立即生效，不等 5s 单次超时");
});

test("signal: 外部 signal 未中止时，合并 timeoutMs 仍为每次重试分配独立 signal", async () => {
  const controller = new AbortController();
  const seenSignals = [];

  const response = await fetchWithRetry("https://example.test/retry", {
    retries: 1,
    timeoutMs: 500,
    signal: controller.signal,
    sleepImpl: noopSleep,
    fetchImpl: async (_url, options) => {
      seenSignals.push(options.signal);
      if (seenSignals.length === 1) throw new TypeError("fetch failed");
      return okResponse();
    },
  });

  assert.equal(response.status, 200);
  assert.equal(seenSignals.length, 2);
  assert.notEqual(seenSignals[0], seenSignals[1]);
  assert.equal(seenSignals[0].aborted, false);
  assert.equal(seenSignals[1].aborted, false);
});

test("signal: 外部 signal 在重试退避期间中止时立即结束等待，已中止的 signal 不发起请求", async () => {
  const preAborted = new AbortController();
  preAborted.abort(new Error("already cancelled"));
  let preCalls = 0;
  await assert.rejects(
    () =>
      fetchWithRetry("https://example.test/pre", {
        signal: preAborted.signal,
        fetchImpl: async () => {
          preCalls += 1;
          return okResponse();
        },
      }),
    /already cancelled/,
  );
  assert.equal(preCalls, 0);

  const controller = new AbortController();
  let calls = 0;
  const startedAt = Date.now();
  setTimeout(() => controller.abort(new Error("cancelled in backoff")), 40);

  await assert.rejects(
    () =>
      fetchWithRetry("https://example.test/backoff", {
        retries: 2,
        baseDelayMs: 5_000,
        signal: controller.signal,
        fetchImpl: async () => {
          calls += 1;
          return statusResponse(503);
        },
      }),
    /cancelled in backoff/,
  );

  assert.equal(calls, 1);
  assert.ok(Date.now() - startedAt < 500, "退避 sleep 应随外部 signal 立即中断");
});

test("defaultFetchHtml / defaultFetchJson 支持可选 signal 与 headers 透传，并兼容无 options 调用", async () => {
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, options) => {
    seen.push({ url, options });
    if (options.signal?.aborted) throw options.signal.reason;
    if (url.endsWith(".json")) {
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    }
    return new Response("<p>hi</p>", { headers: { "content-type": "text/html;charset=utf-8" } });
  };

  try {
    const controller = new AbortController();
    const html = await defaultFetchHtml("https://example.test/page", { signal: controller.signal });
    assert.equal(html, "<p>hi</p>");

    const json = await defaultFetchJson("https://example.test/data.json", {
      signal: controller.signal,
      headers: { authorization: "Bearer test-token" },
    });
    assert.deepEqual(json, { ok: true });
    assert.equal(seen[1].options.headers.authorization, "Bearer test-token");

    // 触发外部 abort，已创建的合并 signal 应同步置为 aborted
    controller.abort(new Error("stop"));
    assert.equal(seen[0].options.signal.aborted, true);
    assert.equal(seen[1].options.signal.aborted, true);

    // 兼容旧单参数调用
    const plainJson = await defaultFetchJson("https://example.test/plain.json");
    assert.deepEqual(plainJson, { ok: true });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
