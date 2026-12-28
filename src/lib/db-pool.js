import pg from "pg";
import { getCloudflareContext } from "@opennextjs/cloudflare";

// 连接级故障的重试上限（含首次尝试）。
// 2026-10-09 事故：采集第一句 listEvents 就撞上 Supabase pooler 主动断开
// （`Connection terminated unexpectedly`，见 pg/lib/client.js 的 con.once('end')），
// 整个采集进程以未捕获异常退出、整轮白跑。
// 判据：10-05 / 10-08 / 10-09 三次报错行号完全一致，且 10-08 那次 06:12 失败、
// 06:18 重跑即成功 → 这是瞬时抖动，重试能救，不是代码缺陷。
//
// 2026-10-21 调整（第 5 次同类：10-05/08/09/17/21）：
// 原先只有 3 次尝试，而每次「语句发出后」失败都要等内核放弃 TCP 重传才能发现，
// 实测 140 / 174 秒 —— 3 次尝试实际只相当于试了 3 下，pooler 抖超过 5 分钟就整轮白跑。
// 现在改成「查询级 20 秒超时（DB_QUERY_TIMEOUT_MS）把单次失败压进 20 秒 + 8 次尝试」：
// 同样 5 分钟内能真试 8 次，而不是 3 次。
export const DB_RETRY_ATTEMPTS = 8;
// 第 n 次失败后的等待毫秒数（超出数组长度就沿用最后一个值）。
// 8 次尝试 + 这套退避 → 最坏窗口约 4.6 分钟（160 秒的尝试 + 117 秒的等待）。
export const DB_RETRY_BACKOFF_MS = [1000, 3000, 8000, 15_000, 30_000];
// 建立连接的超时。pg 默认 0 = 永远等；实测被 pooler 挂住时能拖到 ~117 秒才报错。
export const DB_CONNECT_TIMEOUT_MS = 15_000;
// 查询级读超时（客户端侧，pg 抛 `Query read timeout`）。
// 没有它的时候，「语句已发出、对端已经断了但包被黑洞吞掉」只能等内核 TCP 重传放弃，
// 实测 140–174 秒/次。⚠️ 这个错误必须算「连接坏了」，否则它会变成不可重试的硬失败。
export const DB_QUERY_TIMEOUT_MS = 20_000;
// 空闲连接 10 秒后回收，避免拿着一条已经被 pooler 关掉的连接去发语句。
export const DB_IDLE_TIMEOUT_MS = 10_000;
// TCP keepalive：默认关闭，死对端只能靠应用层超时发现。10 秒起探，配合上面的查询超时。
export const DB_KEEPALIVE_INITIAL_DELAY_MS = 10_000;

// 线上 Cloudflare Workers / Hyperdrive 读路径快速失败策略：
// 后台采集脚本容忍 ~4.6 分钟的 8 次长退避，但 Web/API 请求挂住数分钟会导致 Worker 超时与连接耗尽，
// 因此 Hyperdrive 路径收紧连接/查询超时并只做 1 次快速重试（共 2 次尝试）。
export const HYPERDRIVE_RETRY_ATTEMPTS = 2;
export const HYPERDRIVE_RETRY_BACKOFF_MS = [300];
export const HYPERDRIVE_CONNECT_TIMEOUT_MS = 5_000;
export const HYPERDRIVE_QUERY_TIMEOUT_MS = 8_000;

export function getDbPolicy(config) {
  if (config?.isHyperdrive || config?.maxUses === 1) {
    return {
      attempts: HYPERDRIVE_RETRY_ATTEMPTS,
      backoff: HYPERDRIVE_RETRY_BACKOFF_MS,
      connectionTimeoutMillis: HYPERDRIVE_CONNECT_TIMEOUT_MS,
      query_timeout: HYPERDRIVE_QUERY_TIMEOUT_MS,
    };
  }
  return {
    attempts: DB_RETRY_ATTEMPTS,
    backoff: DB_RETRY_BACKOFF_MS,
    connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS,
    query_timeout: DB_QUERY_TIMEOUT_MS,
  };
}

// 「连接没了」而不是「SQL 有问题」的错误集合。SQL 报错（如 42601 语法错）不该重试。
const CONNECTION_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);
const CONNECTION_ERROR_PATTERN =
  /connection terminated|connection ended|server closed the connection|client has encountered a connection error|terminating connection due to administrator command|query read timeout/i;

export function isRetryableConnectionError(error) {
  if (!error) return false;
  const code = error.code ? String(error.code).toUpperCase() : "";
  if (CONNECTION_ERROR_CODES.has(code)) return true;
  return CONNECTION_ERROR_PATTERN.test(String(error.message || ""));
}

const WRITE_KEYWORD_PATTERN =
  /\b(insert|update|delete|merge|create|alter|drop|truncate|grant|revoke|copy|call|do|lock|vacuum|reindex|cluster|refresh)\b/i;

// 剥离 SQL 注释、单/双引号内容及 PostgreSQL 美元引号字符串，避免把字面量或注释里的词误判为写语句，
// 也避免把带前导注释或写操作 CTE（WITH ... INSERT/UPDATE/DELETE）的语句误判为只读。
function stripSqlCommentsAndLiterals(sql) {
  let out = "";
  let i = 0;
  const len = sql.length;

  while (i < len) {
    const ch = sql[i];
    const next = sql[i + 1];

    // 行注释 -- ...
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") i += 1;
      out += " ";
      continue;
    }

    // 块注释 /* ... */（支持 PostgreSQL 嵌套块注释）
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      out += " ";
      continue;
    }

    // 单引号字符串（含 E'...' 反斜杠转义与 '' 双写转义）
    if (ch === "'" || ((ch === "e" || ch === "E") && next === "'" && (i === 0 || !/[a-zA-Z0-9_$]/.test(sql[i - 1])))) {
      const isEscapeString = ch === "e" || ch === "E";
      i += isEscapeString ? 2 : 1;
      while (i < len) {
        if (isEscapeString && sql[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += " '' ";
      continue;
    }

    // 双引号标识符 "..."
    if (ch === '"') {
      i += 1;
      while (i < len) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += ' "" ';
      continue;
    }

    // PostgreSQL 美元引号字符串 $$...$$ 或 $tag$...$tag$（不把 $1 参数占位符当美元引号）
    if (ch === "$") {
      const tagMatch = /^\$(?:[a-zA-Z_][a-zA-Z0-9_]*)?\$/.exec(sql.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const endIndex = sql.indexOf(tag, i + tag.length);
        i = endIndex === -1 ? len : endIndex + tag.length;
        out += " '' ";
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return out;
}

// 只有只读语句允许在「语句已经发出之后」重试 —— 写语句此时无法判断服务端是否已经执行，
// 重试可能写出重复行，所以宁可让它失败。
export function isReadOnlyStatement(sqlText) {
  const cleaned = stripSqlCommentsAndLiterals(String(sqlText ?? "")).trim().replace(/;+\s*$/, "");
  if (!cleaned) return false;
  // 多条语句拼在一起时保守按非只读处理（例如 "select 1; delete from ..."）
  if (cleaned.includes(";")) return false;
  if (!/^(select|with|show|explain|values)\b/i.test(cleaned)) return false;
  if (WRITE_KEYWORD_PATTERN.test(cleaned)) return false;
  return true;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffFor(backoff, attempt) {
  if (!Array.isArray(backoff) || backoff.length === 0) return 0;
  return backoff[Math.min(attempt - 1, backoff.length - 1)];
}

function retryPolicy(options = {}) {
  const attempts =
    Number.isFinite(options.attempts) && options.attempts > 0 ? Math.floor(options.attempts) : DB_RETRY_ATTEMPTS;
  return {
    attempts,
    backoff: options.backoff || DB_RETRY_BACKOFF_MS,
    sleepImpl: options.sleep || sleep,
    onRetry:
      options.onRetry ||
      (({ phase, attempt, error }) => {
        const phaseLabel = phase === "connect" ? "建立连接" : "执行语句";
        console.error(`[db] ${phaseLabel}失败，第 ${attempt} 次重试：${error?.message || error}`);
      }),
  };
}

// 池里空闲连接被对端切断时 pg-pool 会 emit('error')；没有监听器就是未捕获异常，
// 会把整个采集进程直接带崩 —— 必须挂一个，把连接池自身的报错降级成日志。
function attachPoolErrorLogger(pool, label) {
  pool.on("error", (error) => {
    console.error(`[db]${label} 连接池报了连接错误（该连接已被移除，后续查询会自动重建）：${error?.message || error}`);
  });
}

// pg-pool 把连接租出去时会先摘掉自己的 error 监听（_acquireClient 里的
// client.removeListener('error', idleListener)）—— 租用期间连接上没有任何监听器。
// 此时若对端关掉连接，pg 会在 socket 的 end 回调里同步 emit('error')
// （pg/lib/client.js 的 con.once('end') → _handleErrorEvent），node 直接以
// Unhandled 'error' event 结束进程，pool.on('error') 也拦不到（那条只管空闲连接）。
// 2026-10-11 事故就是这个形状：那次跑的是含退避重试的 43539c2，日志里一条 [db] 重试都没有，
// 崩溃信息是 Emitted 'error' event on Client instance（不是 on Pool instance）。
// 这里只负责「别让进程被带走」：错误本身照样由 client.query() 的 reject 传出，
// 走哪条重试分支仍由 runStatementWithRetry 决定。用完必须拆掉，别在归还的连接上留监听。
export function attachCheckoutErrorGuard(client, label = "") {
  const onError = (error) => {
    console.error(`[db]${label} 连接在租用期间被对端关闭（失败已交给当前语句处理）：${error?.message || error}`);
  };
  client.on("error", onError);
  return () => client.removeListener("error", onError);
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

export function getDatabaseConfig(env = process.env) {
  try {
    const { env: cfEnv } = getCloudflareContext();
    if (cfEnv?.HYPERDRIVE?.connectionString) {
      return {
        connectionString: cfEnv.HYPERDRIVE.connectionString,
        maxUses: 1,
        isHyperdrive: true,
      };
    }
  } catch {
    // Local Node scripts and non-Cloudflare runtimes.
  }

  if (!env.DATABASE_URL) return null;

  return {
    connectionString: env.DATABASE_URL,
    ssl: databaseSsl(env.DATABASE_URL),
    isHyperdrive: false,
  };
}

// 拿一条连接，连接级故障时退避重试。
// 这一步失败意味着「语句从未发出」，所以写语句也敢重试。
export async function acquireWithRetry(pool, options = {}) {
  const { attempts, backoff, sleepImpl, onRetry } = retryPolicy(options);
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await pool.connect();
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !isRetryableConnectionError(error)) throw error;
      onRetry({ phase: "connect", attempt, error });
      await sleepImpl(backoffFor(backoff, attempt));
    }
  }

  throw lastError;
}

// 显式拆开 pg 的 pool.query 内部「拿连接」与「发语句」两步，才能区分两类失败：
//   · 拿连接失败 → 语句从未发出 → 重试永远安全（写语句也一样）
//   · 发语句之后失败 → 只有只读语句能安全重试，写语句原样抛错
// （pool.query 把两步揉在一起，报错时无法区分，这是 10-09 事故里整轮采集被一句话掐死的原因之一。）
export async function runStatementWithRetry(pool, sqlText, params = [], options = {}) {
  const { attempts, backoff, sleepImpl, onRetry } = retryPolicy(options);
  const readOnly = isReadOnlyStatement(sqlText);
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let client;
    try {
      client = await pool.connect();
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !isRetryableConnectionError(error)) throw error;
      onRetry({ phase: "connect", attempt, error });
      await sleepImpl(backoffFor(backoff, attempt));
      continue;
    }

    const detachGuard = attachCheckoutErrorGuard(client);
    try {
      const result = await client.query(sqlText, params);
      client.release();
      return result;
    } catch (error) {
      const connectionBroken = isRetryableConnectionError(error);
      // 连接坏了就丢弃（别放回池里给下一条语句用）；只是 SQL 报错就把连接归还。
      client.release(connectionBroken ? error : undefined);
      lastError = error;
      if (attempt >= attempts || !connectionBroken || !readOnly) throw error;
      onRetry({ phase: "query", attempt, error });
      await sleepImpl(backoffFor(backoff, attempt));
    } finally {
      detachGuard();
    }
  }

  throw lastError;
}

function getLocalPool(config) {
  if (!runQuery.localPool) {
    const policy = getDbPolicy(config);
    runQuery.localPool = new pg.Pool({
      connectionString: config.connectionString,
      ssl: config.ssl,
      connectionTimeoutMillis: policy.connectionTimeoutMillis,
      idleTimeoutMillis: DB_IDLE_TIMEOUT_MS,
      query_timeout: policy.query_timeout,
      keepAlive: true,
      keepAliveInitialDelayMillis: DB_KEEPALIVE_INITIAL_DELAY_MS,
    });
    attachPoolErrorLogger(runQuery.localPool, "");
  }
  return runQuery.localPool;
}

export async function runQuery(sqlText, params = [], env = process.env) {
  const config = getDatabaseConfig(env);
  if (!config) {
    throw new Error("DATABASE_URL is required");
  }

  const policy = getDbPolicy(config);

  if (config.isHyperdrive || config.maxUses === 1) {
    // Hyperdrive：每次调用新建一个 maxUses:1 的池，用完即关；走快速失败策略避免线上读挂起数分钟。
    const pool = new pg.Pool({
      connectionString: config.connectionString,
      ssl: config.ssl,
      maxUses: 1,
      connectionTimeoutMillis: policy.connectionTimeoutMillis,
      query_timeout: policy.query_timeout,
    });
    attachPoolErrorLogger(pool, "（Hyperdrive）");
    try {
      return await runStatementWithRetry(pool, sqlText, params, {
        attempts: policy.attempts,
        backoff: policy.backoff,
      });
    } finally {
      await pool.end().catch(() => {});
    }
  }

  return runStatementWithRetry(getLocalPool(config), sqlText, params, {
    attempts: policy.attempts,
    backoff: policy.backoff,
  });
}

/**
 * 在同一个连接上执行事务：租借单个 client，保证 BEGIN/COMMIT 不跨连接
 * （Hyperdrive 场景下 runQuery 每次新建 maxUses:1 的池，BEGIN..COMMIT 会散落到不同连接）。
 *
 * 只对「拿连接」重试：事务内某条语句失败后状态未知，靠 rollback 收尾并原样抛出，
 * 不在这里重跑整个事务（重跑会重复 DELETE/INSERT）。
 */
export async function runTransaction(statements, env = process.env) {
  const config = getDatabaseConfig(env);
  if (!config) {
    throw new Error("DATABASE_URL is required");
  }

  const policy = getDbPolicy(config);
  const pool = new pg.Pool({
    connectionString: config.connectionString,
    ssl: config.ssl,
    max: 1,
    connectionTimeoutMillis: policy.connectionTimeoutMillis,
    query_timeout: policy.query_timeout,
    keepAlive: true,
    keepAliveInitialDelayMillis: DB_KEEPALIVE_INITIAL_DELAY_MS,
  });
  attachPoolErrorLogger(pool, "（事务）");

  try {
    const client = await acquireWithRetry(pool, {
      attempts: policy.attempts,
      backoff: policy.backoff,
    });
    const detachGuard = attachCheckoutErrorGuard(client, "（事务）");
    try {
      await client.query("begin");
      const results = [];
      for (const statement of statements) {
        results.push(await client.query(statement.sql, statement.params || []));
      }
      await client.query("commit");
      return results;
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    } finally {
      client.release();
      detachGuard();
    }
  } finally {
    await pool.end().catch(() => {});
  }
}
