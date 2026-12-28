// 订阅提醒的定时发送（每小时第 5 分）。
//
// 触发方式：本目录的 config.json 里配了 timer 触发器，上传云函数时一并生效。
//
// 流程：
//   1. 按 _id 游标分页取 remind_at <= 现在 且 sent = false 的记录（单批 50，单轮上限 300）
//   2. 每轮仅调用一次 events 云函数拉取当前窗口全量活动建 Map<slug, event>（消除 N+1 RPC）；
//      拉取失败时记录错误并直接中止本轮，绝不把提醒误标为 activity-gone 或 sent: true
//   3. 用最新时间重算提醒时刻：改期到更晚 → 更新记录等下一轮；活动没了 / 已结束 → 标记跳过
//   4. 调 subscribeMessage.send 发送：
//      - 永久失败（用户拒收 43101 / 参数错 47003 / openid 无效 40003 等）直接标 sent = true
//      - 临时异常累加 retry_count，小于 3 次保留待下次重试，达到 3 次才标 sent = true
//   5. 每轮末尾清理 30 天前已发送（sent = true）的过期记录（清理失败不影响主流程）
//
// 时区：库里存的是 +08:00 的 ISO 串，查询前要把「现在」也格式化成同一个形状，
// 否则用 UTC 的 Z 串去比较会整体错 8 小时。

const cloud = require("wx-server-sdk");

const policy = require("./lib/policy.js");
const schedule = require("./lib/schedule.js");

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();
const _ = db.command;

const COLLECTION = "reminders";
const TEMPLATE_ID = process.env.SUBSCRIBE_TMPL_ID || "8u57MzburW1sXnbqpEO0t8WMfTmlEmXo6Wj9GjKBntM";
const PAGE = "pages/detail/detail";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const { clipThing, shanghaiDayOf, shanghaiIso, shiftDays } = schedule;
const {
  BATCH,
  MAX_PER_RUN,
  MAX_RETRY_COUNT,
  RETENTION_DAYS,
  buildFailurePatch,
  cleanupCutoffIso,
  processPendingBatches,
} = policy;

/** 模板字段：date3 只能是单个日期，不能是区间 */
function buildData(item, event) {
  const anchorIso = item.anchor_kind === "end" ? event.end_time || event.start_time : event.start_time;
  const [year, month, day] = shanghaiDayOf(anchorIso).split("-");
  return {
    thing2: { value: clipThing(event.title) },
    date3: { value: year ? `${year}年${Number(month)}月${Number(day)}日` : "" },
    thing4: { value: item.anchor_kind === "end" ? "展览即将闭展，别错过" : "活动就要开始了，别错过" },
  };
}

async function markSent(id, patch) {
  await db.collection(COLLECTION).doc(id).update({ data: { sent: true, ...patch } });
}

exports.main = async () => {
  const now = Date.now();
  const nowIso = shanghaiIso(now);
  const today = shanghaiDayOf(now);
  const cutoffIso = cleanupCutoffIso(now, RETENTION_DAYS);

  const summary = await processPendingBatches({
    batchSize: BATCH,
    maxPerRun: MAX_PER_RUN,
    onWarn: (...args) => console.warn("[remind-sender]", ...args),

    async fetchBatch({ cursor, limit }) {
      const condition = { sent: false, remind_at: _.lte(nowIso) };
      if (cursor) condition._id = _.gt(cursor);
      const res = await db
        .collection(COLLECTION)
        .where(condition)
        .orderBy("_id", "asc")
        .limit(limit)
        .get();
      return res.data || [];
    },

    async loadEvents() {
      const res = await cloud.callFunction({ name: "events", data: {} });
      return res && res.result;
    },

    async processItem(item, eventMap) {
      const event = item.slug ? eventMap.get(item.slug) : null;

      // 活动被清理或 slug 变了 → 不再发提醒
      if (!event) {
        await markSent(item._id, { skip_reason: "activity-gone" });
        return "skipped";
      }

      const anchorIso = item.anchor_kind === "end" ? event.end_time || event.start_time : event.start_time;
      const anchorDay = shanghaiDayOf(anchorIso);
      const leadDays = item.lead_days === 3 ? 3 : 1;
      const nextAt = shiftDays(anchorDay, -leadDays);

      if (!nextAt) {
        await markSent(item._id, { skip_reason: "no-anchor" });
        return "skipped";
      }

      // 活动改期到更晚：更新记录，等下一个整点再判
      if (new Date(nextAt).getTime() > now) {
        await db.collection(COLLECTION).doc(item._id).update({
          data: {
            remind_at: nextAt,
            title: String(event.title || "").slice(0, 200),
            start_time: event.start_time || null,
            end_time: event.end_time || null,
            rescheduled_at: db.serverDate(),
          },
        });
        return "rescheduled";
      }

      // 活动已经结束（闭展日早于今天）
      if (shanghaiDayOf(event.end_time || event.start_time) < today) {
        await markSent(item._id, { skip_reason: "ended" });
        return "skipped";
      }

      try {
        await cloud.openapi.subscribeMessage.send({
          touser: item.openid,
          templateId: TEMPLATE_ID,
          page: `${PAGE}?slug=${item.slug || ""}`,
          miniprogramState: "formal",
          data: buildData(item, event),
        });
      } catch (error) {
        const decision = buildFailurePatch(item, error, MAX_RETRY_COUNT);
        await db
          .collection(COLLECTION)
          .doc(item._id)
          .update({ data: decision.patch })
          .catch(() => {});
        console.warn(
          "[remind-sender]",
          decision.giveUp ? "发送放弃" : `发送暂败（第 ${decision.retryCount} 次，待重试）`,
          item.slug,
          decision.reason,
        );
        return decision.giveUp ? "failed" : "retried";
      } finally {
        // 订阅消息接口有 QPS 限制，串行 + 60ms 间隔足够稳
        await sleep(60);
      }

      await markSent(item._id, { sent_at: db.serverDate() }).catch((error) => {
        console.warn("[remind-sender] 回写 sent 状态失败", item.slug, error && (error.errMsg || error.message || error));
      });
      return "sent";
    },

    async cleanupExpired() {
      const res = await db
        .collection(COLLECTION)
        .where({ sent: true, remind_at: _.lt(cutoffIso) })
        .remove();
      return res && res.stats ? res.stats.removed : 0;
    },
  });

  console.log("[remind-sender]", JSON.stringify(summary));
  return summary;
};
