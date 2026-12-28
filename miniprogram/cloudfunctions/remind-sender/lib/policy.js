// 提醒发送侧的纯策略逻辑（CommonJS，不依赖 wx-server-sdk，方便单测）：
//   1. 全量活动拉取结果校验与 Map<slug, event> 构造（消除 N+1 RPC）
//   2. 订阅消息发送错误分类（永久拒收 vs 临时异常）与重试补丁计算
//   3. 基于 _id 游标的分页批处理调度（带单轮上限，避免临时失败记录在同一轮内反复重入）
//   4. 30 天过期已发送记录的截止时刻计算

const schedule = require("./schedule.js");

const BATCH = 50;
const MAX_PER_RUN = 300;
const MAX_RETRY_COUNT = 3;
const RETENTION_DAYS = 30;
const DAY_MS = 86_400_000;

// 微信 subscribeMessage.send 的永久性错误码：重试不会变好，直接标 sent: true 退出队列
//   40003: openid 无效
//   40037: template_id 不正确
//   41030: page 路径不正确
//   43101: 用户拒收或一次性订阅额度已用完
//   47003: 模板参数校验失败
const PERMANENT_ERR_CODES = new Set([40003, 40037, 41030, 43101, 47003]);

function extractErrCode(error) {
  if (!error || typeof error !== "object") return null;
  const raw = error.errCode !== undefined ? error.errCode : error.errcode !== undefined ? error.errcode : error.code;
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function isPermanentSendError(error) {
  const code = extractErrCode(error);
  return code !== null && PERMANENT_ERR_CODES.has(code);
}

function formatErrorReason(error) {
  if (!error) return "unknown error";
  const code = error.errCode !== undefined ? error.errCode : error.errcode !== undefined ? error.errcode : "";
  const msg = error.errMsg || error.message || error;
  return `${code} ${msg}`.trim().slice(0, 200);
}

/**
 * 计算发送失败时的数据库更新补丁。
 * - 永久性失败（如 43101/47003/40003）：直接 sent: true，不再重试
 * - 临时异常：累加 retry_count，小于 maxRetries（默认 3）时不标 sent: true 留待下次重试，
 *   达到 maxRetries 时标 sent: true 避免坏记录永久阻塞队列
 */
function buildFailurePatch(item, error, maxRetries = MAX_RETRY_COUNT) {
  const reason = formatErrorReason(error);
  const rawCount = Number(item && item.retry_count);
  const prevRetries = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;

  if (isPermanentSendError(error)) {
    return {
      giveUp: true,
      permanent: true,
      retryCount: prevRetries,
      reason,
      patch: { sent: true, error: reason, permanent_failure: true },
    };
  }

  const nextRetries = prevRetries + 1;
  const giveUp = nextRetries >= maxRetries;
  const patch = giveUp
    ? { sent: true, retry_count: nextRetries, error: reason }
    : { retry_count: nextRetries, error: reason };

  return {
    giveUp,
    permanent: false,
    retryCount: nextRetries,
    reason,
    patch,
  };
}

/**
 * 校验 events 云函数返回并构建 Map<slug, event>。
 * 返回错误或结构异常时直接抛错，由调用方中止本轮，切勿把提醒误标为 activity-gone。
 */
function buildEventMap(result) {
  if (!result || result.error || !Array.isArray(result.events)) {
    const detail = result && result.error ? String(result.error) : "invalid events payload";
    throw new Error(`events fetch failed: ${detail}`);
  }
  const map = new Map();
  for (const event of result.events) {
    if (event && typeof event.slug === "string" && event.slug) {
      map.set(event.slug, event);
    }
  }
  return map;
}

/** 计算过期已发送记录的上海时间 ISO 截止线（默认 30 天前） */
function cleanupCutoffIso(nowMs, retentionDays = RETENTION_DAYS) {
  return schedule.shanghaiIso(nowMs - retentionDays * DAY_MS);
}

/**
 * 分页拉取并处理待发提醒的编排纯函数（通过回调解耦云开发 SDK）：
 * - 拉取到至少一条待发提醒时，全轮仅调用一次 loadEvents 建 Map<slug, event>
 * - 若 loadEvents 失败，立即中止本轮且不修改任何提醒记录
 * - 用 _id 游标翻页（上限 maxPerRun），避免临时失败记录在同一轮重复消费或跳过后续记录
 * - 每轮末尾执行过期已发送记录清理，忽略清理异常不影响主流程
 */
async function processPendingBatches({
  fetchBatch,
  loadEvents,
  processItem,
  cleanupExpired,
  batchSize = BATCH,
  maxPerRun = MAX_PER_RUN,
  onWarn = () => {},
}) {
  const summary = {
    checked: 0,
    sent: 0,
    rescheduled: 0,
    skipped: 0,
    failed: 0,
    retried: 0,
    cleaned: 0,
  };

  let limit = Math.min(batchSize, maxPerRun);
  let batch;
  try {
    batch = await fetchBatch({ cursor: null, limit });
  } catch (error) {
    if (error && /collection not exists/i.test(error.errMsg || error.message || "")) {
      return { ok: true, checked: 0 };
    }
    throw error;
  }

  if (!Array.isArray(batch) || batch.length === 0) {
    if (cleanupExpired) {
      try {
        const removed = await cleanupExpired();
        summary.cleaned = Number(removed) || 0;
      } catch (error) {
        onWarn("清理过期记录失败", formatErrorReason(error));
      }
    }
    return { ok: true, ...summary };
  }

  let eventMap;
  try {
    const eventsResult = await loadEvents();
    eventMap = buildEventMap(eventsResult);
  } catch (error) {
    const reason = formatErrorReason(error);
    onWarn("拉取窗口活动失败，中止本轮避免误标 activity-gone", reason);
    return { ok: false, aborted: true, error: reason, ...summary };
  }

  while (Array.isArray(batch) && batch.length > 0 && summary.checked < maxPerRun) {
    for (const item of batch) {
      if (summary.checked >= maxPerRun) break;
      summary.checked += 1;
      const outcome = await processItem(item, eventMap);
      if (outcome && Object.prototype.hasOwnProperty.call(summary, outcome)) {
        summary[outcome] += 1;
      }
    }

    if (batch.length < limit || summary.checked >= maxPerRun) break;

    const cursor = batch[batch.length - 1] && batch[batch.length - 1]._id;
    if (!cursor) break;

    limit = Math.min(batchSize, maxPerRun - summary.checked);
    batch = await fetchBatch({ cursor, limit });
  }

  if (cleanupExpired) {
    try {
      const removed = await cleanupExpired();
      summary.cleaned = Number(removed) || 0;
    } catch (error) {
      onWarn("清理过期记录失败", formatErrorReason(error));
    }
  }

  return { ok: true, ...summary };
}

module.exports = {
  BATCH,
  MAX_PER_RUN,
  MAX_RETRY_COUNT,
  RETENTION_DAYS,
  PERMANENT_ERR_CODES,
  extractErrCode,
  isPermanentSendError,
  formatErrorReason,
  buildFailurePatch,
  buildEventMap,
  cleanupCutoffIso,
  processPendingBatches,
};
