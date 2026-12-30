// services/ops/opsDailyValueService.js
//
// Daily values, Phase 7: a number that changes every day and that other
// things are priced from (the gold rate: 22K and 24K). Every rate ever set
// is kept in ops_daily_values; "the rate for a day" is simply the latest row
// set for that day. Code never updates or deletes a row: a correction is a
// new row.
//
// Which values exist for a business comes from its system's settings
// (settings.daily_values: [{ key, label, unit }]), never from this file.
//
// Safety guards (the rate drives real money later):
//   - the value must be a sensible positive number,
//   - the date can't be in the future, and only the owner can use another
//     date than today (back-dating),
//   - a value more than rate_guard.max_change_percent away from the last one
//     (default 5%) is flagged "big change": the person must see the warning
//     and confirm it (this catches 724 typed instead of 7240).

import { scoped } from "../../utils/scoped.js";
import { logEvent } from "./opsEventService.js";

export class ValueError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const MAX_VALUE = 10_000_000;
const MAX_BACKDATE_DAYS = 90;
const DEFAULT_GUARD_PERCENT = 5;
const COLS = "value_id, key, value, unit, value_date, set_at, set_by, source";

// ── small helpers ───────────────────────────────────────────────────────────

/** Today's date (YYYY-MM-DD) in the business's time zone. */
export function todayIn(tz = "Asia/Kolkata", now = new Date()) {
  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return p; // en-CA gives YYYY-MM-DD
}

export async function timezoneOfBusiness(owner_user_id) {
  const { data } = await scoped(owner_user_id)
    .select("ops_settings", "timezone")
    .maybeSingle();
  return data?.timezone || "Asia/Kolkata";
}

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
/** "2026-12-19" -> "19 Dec" (with the year when it is not this year). */
export function dayLabel(dateStr, tz = "Asia/Kolkata") {
  const [y, m, d] = String(dateStr).split("-").map(Number);
  const thisYear = Number(todayIn(tz).slice(0, 4));
  return `${d} ${MONTHS[m - 1]}${y !== thisYear ? ` ${y}` : ""}`;
}

/** "9:10 am" in the business's time zone. */
export function timeLabel(ts, tz = "Asia/Kolkata") {
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: tz,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  })
    .format(new Date(ts))
    .replace(/\s?([AP]M)/i, (_, ap) => ` ${ap.toLowerCase()}`);
}

export const money = (n) =>
  Number(n).toLocaleString("en-IN", { maximumFractionDigits: 2 });

/** "7,240", "Rs 7240", 7240.5 -> 7240.5; anything unusable -> ValueError. */
export function cleanValue(raw) {
  let n;
  if (typeof raw === "number") n = raw;
  else {
    const t = String(raw ?? "")
      .toLowerCase()
      .replace(/₹|\brs\.?|\binr\b/g, "")
      .replace(/[,\s]/g, "")
      .replace(/\/?g(ram)?$/, "");
    // digits with an optional decimal part only: "7240", "7240.5"
    n = /^\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
  }
  if (!Number.isFinite(n) || n <= 0)
    throw new ValueError("BAD_VALUE", "The rate must be a number above 0.");
  if (n > MAX_VALUE)
    throw new ValueError("BAD_VALUE", "That rate looks far too large.");
  return Math.round(n * 100) / 100;
}

const utcDay = (s) => {
  const [y, m, d] = s.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
};
const daysBetween = (a, b) => Math.round((utcDay(b) - utcDay(a)) / 86400000);
/** "2026-12-22" -> "2026-12-21" */
const dayBefore = (s) =>
  new Date(utcDay(s) - 86400000).toISOString().slice(0, 10);

// ── reading ─────────────────────────────────────────────────────────────────

/** The value set for exactly this date (latest row), or null. */
export async function valueOnDate(owner_user_id, key, date) {
  const { data, error } = await scoped(owner_user_id)
    .select("ops_daily_values", COLS)
    .eq("key", key)
    .eq("value_date", date)
    .order("set_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  return data?.[0] || null;
}

/** The latest value for this date or the closest earlier day, or null. */
export async function valueUpTo(owner_user_id, key, date) {
  const { data, error } = await scoped(owner_user_id)
    .select("ops_daily_values", COLS)
    .eq("key", key)
    .lte("value_date", date)
    .order("value_date", { ascending: false })
    .order("set_at", { ascending: false })
    .limit(1);
  if (error) throw error;
  return data?.[0] || null;
}

/**
 * The values as they stand today: for each key the value of today, or the
 * last known one (is_today = false).
 */
export async function currentValues(owner_user_id, settings) {
  const tz = await timezoneOfBusiness(owner_user_id);
  const today = todayIn(tz);
  const out = [];
  for (const dv of settings?.daily_values || []) {
    const row = await valueUpTo(owner_user_id, dv.key, today);
    // The last value of an earlier day, to show the change ("up Rs 60").
    const prev = row
      ? await valueUpTo(owner_user_id, dv.key, dayBefore(row.value_date))
      : null;
    out.push({
      key: dv.key,
      label: dv.label || dv.key,
      unit: dv.unit || null,
      value: row ? Number(row.value) : null,
      value_date: row?.value_date || null,
      set_at: row?.set_at || null,
      set_by: row?.set_by || null,
      is_today: !!row && row.value_date === today,
      previous_value: prev ? Number(prev.value) : null,
      previous_date: prev?.value_date || null,
      change:
        row && prev
          ? Math.round((Number(row.value) - Number(prev.value)) * 100) / 100
          : null,
    });
  }
  return { today, timezone: tz, values: out };
}

/** Every rate ever set, newest first. */
export async function valueHistory(
  owner_user_id,
  { key = null, limit = 50, offset = 0 } = {},
) {
  let q = scoped(owner_user_id)
    .select("ops_daily_values", COLS)
    .order("value_date", { ascending: false })
    .order("set_at", { ascending: false })
    .range(offset, offset + Math.min(Number(limit) || 50, 200) - 1);
  if (key) q = q.eq("key", key);
  const { data, error } = await q;
  if (error) throw error;
  return data || [];
}

/** The plain-text answer for "rate" / "aaj ka rate" (no AI, no credits). */
export async function rateText(owner_user_id, settings) {
  const { today, timezone, values } = await currentValues(
    owner_user_id,
    settings,
  );
  const known = values.filter((v) => v.value !== null);
  if (!known.length) return "No gold rate has been set yet.";
  const fresh = known.filter((v) => v.is_today);
  const line = (list) =>
    list
      .map(
        (v) =>
          `${v.label} Rs ${money(v.value)}${v.unit ? "/" + v.unit.split("/")[1] : ""}`,
      )
      .join(", ");
  if (fresh.length === values.length) {
    const last = fresh
      .map((v) => v.set_at)
      .sort()
      .pop();
    return `Gold rate today (${dayLabel(today, timezone)}): ${line(fresh)}. Set at ${timeLabel(last, timezone)}.`;
  }
  const lines = [`Today's rate isn't set yet (${dayLabel(today, timezone)}).`];
  const stale = known.filter((v) => !v.is_today);
  const byDate = new Map();
  for (const v of stale) {
    if (!byDate.has(v.value_date)) byDate.set(v.value_date, []);
    byDate.get(v.value_date).push(v);
  }
  for (const [d, list] of byDate) {
    const at = list
      .map((v) => v.set_at)
      .sort()
      .pop();
    lines.push(
      `Last set ${dayLabel(d, timezone)} ${timeLabel(at, timezone)}: ${line(list)}.`,
    );
  }
  if (fresh.length) lines.push(`Today: ${line(fresh)}.`);
  return lines.join(" ");
}

// ── setting ─────────────────────────────────────────────────────────────────

/**
 * Checks a request and works out exactly what would be saved. Nothing is
 * written. Returns { date, items, big_change, text }:
 *   items = [{ key, label, unit, value, previous, previous_date, change_percent, big }]
 * Throws ValueError when the request is not allowed or not valid.
 */
export async function planSetValues(
  owner_user_id,
  { values, date = null },
  actor,
  settings,
) {
  const allowed = new Map(
    (settings?.daily_values || []).map((v) => [String(v.key), v]),
  );
  if (!allowed.size)
    throw new ValueError("NO_VALUES", "No daily values are set up yet.");
  if (!Array.isArray(values) || !values.length)
    throw new ValueError(
      "NO_VALUES",
      `Tell me the rate, for example: ${[...allowed.values()].map((v) => `${v.label || v.key} 7240`).join(", ")}.`,
    );
  if (values.length > 10)
    throw new ValueError("BAD_VALUE", "Too many values in one go.");

  const tz = await timezoneOfBusiness(owner_user_id);
  const today = todayIn(tz);
  let day = today;
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date)))
      throw new ValueError("BAD_DATE", "The date must look like 2026-12-17.");
    day = String(date);
    if (day > today)
      throw new ValueError(
        "BAD_DATE",
        "A rate can't be set for a future date.",
      );
    if (day !== today) {
      if (actor?.role !== "owner")
        throw new ValueError(
          "OWNER_ONLY",
          "Only the owner can set a rate for another date.",
          403,
        );
      if (daysBetween(day, today) > MAX_BACKDATE_DAYS)
        throw new ValueError(
          "BAD_DATE",
          `Rates older than ${MAX_BACKDATE_DAYS} days can't be set.`,
        );
    }
  }

  const guard =
    Number(settings?.rate_guard?.max_change_percent) || DEFAULT_GUARD_PERCENT;
  const seen = new Set();
  const items = [];
  for (const v of values) {
    const key = String(v?.key || "").trim();
    const def = allowed.get(key);
    if (!def)
      throw new ValueError(
        "UNKNOWN_KEY",
        `I can set: ${[...allowed.values()].map((d) => `${d.label || d.key} (${d.key})`).join(", ")}.`,
      );
    if (seen.has(key))
      throw new ValueError("BAD_VALUE", `${def.label || key} was given twice.`);
    seen.add(key);
    const value = cleanValue(v.value);
    const prev = await valueUpTo(owner_user_id, key, day);
    const previous = prev ? Number(prev.value) : null;
    const change =
      previous && previous > 0
        ? Math.round(((value - previous) / previous) * 1000) / 10
        : null;
    items.push({
      key,
      label: def.label || key,
      unit: def.unit || null,
      value,
      previous,
      previous_date: prev?.value_date || null,
      change_percent: change,
      big: change !== null && Math.abs(change) > guard,
    });
  }
  const big = items.filter((i) => i.big);
  const per = (i) =>
    `${i.label} Rs ${money(i.value)}${i.unit ? "/" + i.unit.split("/")[1] : ""}`;
  let text = `Gold rate for ${dayLabel(day, tz)}: ${items.map(per).join(", ")}.`;
  if (big.length) {
    text +=
      " WARNING: " +
      big
        .map(
          (i) =>
            `${i.label} is ${Math.abs(i.change_percent)}% ${i.change_percent > 0 ? "higher" : "lower"} than the last rate (Rs ${money(i.previous)} on ${dayLabel(i.previous_date, tz)})`,
        )
        .join("; ") +
      ". Please check the number.";
  }
  return {
    date: day,
    today,
    timezone: tz,
    items,
    big_change: big.length > 0,
    text,
  };
}

/** Saves a plan from planSetValues(). Every value becomes a new row. */
export async function saveSetValues(
  owner_user_id,
  plan,
  actor,
  { source = "chat" } = {},
) {
  const setBy = actor?.staff_id
    ? `${actor.role || "staff"}:${actor.staff_id}`
    : actor?.role || "owner";
  const rows = plan.items.map((i) => ({
    key: i.key,
    value: i.value,
    unit: i.unit,
    value_date: plan.date,
    set_by: setBy,
    source,
  }));
  const { data, error } = await scoped(owner_user_id)
    .insert("ops_daily_values", rows)
    .select(COLS);
  if (error) throw error;
  for (const r of data || []) {
    await logEvent(owner_user_id, {
      kind: "value.set",
      summary: `${r.key} = ${money(r.value)} for ${dayLabel(r.value_date, plan.timezone)}`,
      actor,
      staff_id: actor?.staff_id || null,
      ref_table: "ops_daily_values",
      ref_id: r.value_id,
    });
  }
  return data || [];
}
