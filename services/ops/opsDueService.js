// services/ops/opsDueService.js
//
// Dues (instalments), Phase 7. A member joins with a plan: an amount every
// month, a due day, a start date and a number of months. buildDuesPlan() turns
// that into the exact list of instalments; it is plain date maths with no
// database, so it can be tested on its own.
//
// Rules (agreed in the Phase 7 plan):
//   - The first due date is the first time the due day comes on or after the
//     start date. Start 1 Jan, due day 10  -> first due 10 Jan.
//                  Start 15 Jan, due day 10 -> first due 10 Feb.
//   - Every later instalment falls in the next month, on the due day. A due
//     day that a month does not have (31 in February) is clamped to the last
//     day of that month, and the next month goes back to the real due day:
//     due day 31 -> 31 Jan, 28 Feb, 31 Mar, 30 Apr ...
//   - Dates are plain calendar dates (YYYY-MM-DD), no time zone involved.

import { scoped } from "../../utils/scoped.js";

export class DuePlanError extends Error {}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parses YYYY-MM-DD strictly (31 Feb is refused). Returns { y, m, d } or null. */
export function parseDate(s) {
  const m = DATE_RE.exec(String(s || ""));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (
    t.getUTCFullYear() !== y ||
    t.getUTCMonth() !== mo - 1 ||
    t.getUTCDate() !== d
  )
    return null;
  return { y, m: mo, d };
}

const pad = (n) => String(n).padStart(2, "0");
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const lastDay = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate(); // m = 1..12

/** The due day inside one month, clamped to that month's last day. */
function dueIn(y, m, dueDay) {
  return iso(y, m, Math.min(dueDay, lastDay(y, m)));
}

/**
 * @param {object} p
 * @param {string} p.start_date  YYYY-MM-DD
 * @param {number} p.due_day     1..31
 * @param {number} p.tenure      number of instalments (1..120)
 * @param {number} p.amount      rupees per instalment (> 0)
 * @returns {{seq:number, due_date:string, amount_due:number}[]}
 */
export function buildDuesPlan({ start_date, due_day, tenure, amount }) {
  const start = parseDate(start_date);
  if (!start) throw new DuePlanError("The start date must be a real date.");
  const day = Number(due_day);
  if (!Number.isInteger(day) || day < 1 || day > 31)
    throw new DuePlanError("The due day must be a day of the month (1 to 31).");
  const n = Number(tenure);
  if (!Number.isInteger(n) || n < 1 || n > 120)
    throw new DuePlanError("The number of months must be between 1 and 120.");
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!Number.isFinite(amt) || amt <= 0)
    throw new DuePlanError("The instalment amount must be more than 0.");

  // first month: this month if the due day has not passed the start date
  let y = start.y;
  let m = start.m;
  if (dueIn(y, m, day) < iso(start.y, start.m, start.d)) {
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  const out = [];
  for (let seq = 1; seq <= n; seq++) {
    out.push({ seq, due_date: dueIn(y, m, day), amount_due: amt });
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

/** The member's instalments, oldest first. */
export async function listDues(owner_user_id, record_id) {
  const { data, error } = await scoped(owner_user_id)
    .select(
      "ops_dues",
      "due_id, seq, due_date, amount_due, amount_paid, status, paid_at",
    )
    .eq("record_id", record_id)
    .order("seq", { ascending: true });
  if (error) throw error;
  return data || [];
}

/** "3 of 10 paid", the next unpaid date, and what is still to pay. */
export function summarizeDues(dues) {
  const list = dues || [];
  const paid = list.filter((d) => d.status === "paid").length;
  const open = list.filter((d) => !["paid", "waived"].includes(d.status));
  const next = open[0] || null;
  return {
    total: list.length,
    paid,
    next_due_date: next?.due_date || null,
    next_amount: next
      ? Number(next.amount_due) - Number(next.amount_paid || 0)
      : null,
    remaining_amount: open.reduce(
      (s, d) => s + Number(d.amount_due) - Number(d.amount_paid || 0),
      0,
    ),
  };
}
