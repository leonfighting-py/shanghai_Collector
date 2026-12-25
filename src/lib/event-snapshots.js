import { toShanghaiDayWindow } from "./events.js";

// Cache the complete deduped window, never a filtered subset. Bump when changing
// the stored event format or dedupe semantics. Deploy also warms existing data.
const VERSION = 1;
const DAYS = 7;

export const SNAPSHOT_SCHEMA = `
  create schema if not exists collector_cache;
  create table if not exists collector_cache.windows (
    anchor date primary key,
    format_version integer not null,
    revision text not null,
    payload json not null
  );
`;

function bounds({ startDate, endDate }) {
  return [startDate, startDate + "T00:00:00+08:00", endDate + "T23:59:59+08:00", VERSION];
}

export async function readSnapshot(query, window, where) {
  // A row's xmin changes even on edits that leave updated_at untouched.
  // Compare the ordered row versions in PostgreSQL, without shipping the rows.
  const result = await query(`
    select payload from collector_cache.windows
    where anchor = $1::date and format_version = $4 and revision = (
      select string_agg(id::text || ':' || xmin::text, ',' order by start_time, title, id)
      from events where ${where}
    )`, bounds(window));
  const events = result.rows[0]?.payload;
  return Array.isArray(events) ? events : null;
}

export async function warmSnapshots({ query, where, columns, prepare, now = new Date() }) {
  const today = toShanghaiDayWindow(now).startDate;
  for (let day = 0; day < DAYS; day++) {
    const window = toShanghaiDayWindow(new Date(now.getTime() + day * 86400000));
    const [anchor, start, end] = bounds(window);
    // Capture data and revision from one MVCC snapshot. A concurrent publish
    // can cause a cache miss, but cannot stamp old data with a newer revision.
    const { rows } = await query(`
      select ${columns}, id::text || ':' || xmin::text as row_version
      from events where ${where} order by start_time, title, id`, [start, end]);
    if (!rows.length) continue;
    const versions = rows.map(row => row.row_version);
    const events = await prepare(rows.map(({ row_version, ...event }) => event));
    await query(`
      insert into collector_cache.windows (anchor, format_version, revision, payload)
      values ($1, $2, $3, $4::json)
      on conflict (anchor) do update set format_version = excluded.format_version,
        revision = excluded.revision, payload = excluded.payload`,
      [anchor, VERSION, versions.join(","), JSON.stringify(events)]);
  }
  await query("delete from collector_cache.windows where anchor < $1::date", [today]);
}
