// controllers/opsSchemeController.js
//
// Dashboard (Kinde-authed) endpoints for the gold scheme, Phase 7, mounted
// under /api/ops/scheme. The owner's user_id always comes from req.user (the
// verified login), never from the body or the URL. Same rules as the chat
// tools: a member or a rate is shown first (preview) and saved only when the
// request is sent again with confirm = true.

import {
  isOpsBetaUser,
  isOpsKilled,
  isOpsEnabled,
} from "../services/ops/opsSettingsService.js";
import { isFeatureOn } from "../services/ops/opsFeatureService.js";
import {
  getScheme,
  installScheme,
  assertActive,
} from "../services/ops/opsSchemeService.js";
import {
  planJoin,
  createMember,
  listMembers,
  getMember,
} from "../services/ops/opsRecordService.js";
import {
  planSetValues,
  saveSetValues,
  currentValues,
  valueHistory,
} from "../services/ops/opsDailyValueService.js";
import {
  getLedgerView,
  planTestPayment,
  recordTestPayment,
  planCorrection,
  applyCorrection,
  planOpening,
  applyOpening,
  bookWaitingAfterRate,
} from "../services/ops/opsLedgerService.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ownerActor = () => ({ role: "owner", name: "Owner" });

function fail(res, err, label) {
  if (err?.status && err?.code) {
    return res
      .status(err.status)
      .json({ success: false, error: err.message, code: err.code });
  }
  console.error(`❌ ops scheme ${label}:`, err);
  return res
    .status(500)
    .json({ success: false, error: "Something went wrong. Please try again." });
}

/** Login + Team switched on. The scheme switch is checked separately. */
async function requireTeam(req, res) {
  if (isOpsKilled() || !isOpsBetaUser(req.user.user_id)) {
    res.status(403).json({
      success: false,
      error: "The Team feature is not available for your account yet.",
      code: "OPS_NOT_AVAILABLE",
    });
    return false;
  }
  if (!(await isOpsEnabled(req.user.user_id))) {
    res.status(403).json({
      success: false,
      error: "Switch on the Team feature first.",
      code: "OPS_NOT_ENABLED",
    });
    return false;
  }
  return true;
}

async function requireScheme(req, res) {
  if (!(await requireTeam(req, res))) return null;
  if (!(await isFeatureOn(req.user.user_id, "systems"))) {
    res.status(403).json({
      success: false,
      error: "Switch on 'Gold scheme' under Team > Settings > Features first.",
      code: "SCHEME_NOT_ENABLED",
    });
    return null;
  }
  const scheme = await getScheme(req.user.user_id);
  if (!scheme) {
    res.status(409).json({
      success: false,
      error: "The gold scheme isn't set up yet.",
      code: "SCHEME_NOT_INSTALLED",
    });
    return null;
  }
  return scheme;
}

/** What the forms need to know, taken from the scheme's settings. */
function formRules(scheme) {
  const s = scheme.settings || {};
  const f = (k) => (scheme.type.fields || []).find((x) => x.key === k) || {};
  return {
    name: s.name || "Scheme",
    mode: scheme.system.mode,
    allowed_amounts: s.allowed_amounts || { mode: "any" },
    purities: f("purity").options || [],
    due_day: { min: f("due_day").min ?? 1, max: f("due_day").max ?? 31 },
    tenure: {
      default: f("tenure_months").default ?? 10,
      min: f("tenure_months").min ?? 1,
      max: f("tenure_months").max ?? 36,
    },
    daily_values: s.daily_values || [],
    statuses: scheme.type.statuses || [],
    number_prefix: scheme.type.number_prefix,
  };
}

export const getSchemeStatus = async (req, res) => {
  try {
    if (!(await requireTeam(req, res))) return;
    const enabled = await isFeatureOn(req.user.user_id, "systems");
    if (!enabled)
      return res.json({ success: true, enabled: false, installed: false });
    const scheme = await getScheme(req.user.user_id);
    return res.json({
      success: true,
      enabled: true,
      installed: !!scheme,
      rules: scheme ? formRules(scheme) : null,
    });
  } catch (err) {
    return fail(res, err, "status");
  }
};

export const installSchemeHandler = async (req, res) => {
  try {
    if (!(await requireTeam(req, res))) return;
    if (!(await isFeatureOn(req.user.user_id, "systems"))) {
      return res.status(403).json({
        success: false,
        error:
          "Switch on 'Gold scheme' under Team > Settings > Features first.",
        code: "SCHEME_NOT_ENABLED",
      });
    }
    const { scheme, created } = await installScheme(
      req.user.user_id,
      ownerActor(),
    );
    return res.json({
      success: true,
      created,
      installed: true,
      rules: formRules(scheme),
    });
  } catch (err) {
    return fail(res, err, "install");
  }
};

export const getMembers = async (req, res) => {
  try {
    const scheme = await requireScheme(req, res);
    if (!scheme) return;
    const out = await listMembers(req.user.user_id, scheme, {
      query: String(req.query.query || "").slice(0, 80),
      status: req.query.status ? String(req.query.status) : null,
      limit: Number(req.query.limit) || 50,
      offset: Math.max(Number(req.query.offset) || 0, 0),
    });
    return res.json({ success: true, ...out });
  } catch (err) {
    return fail(res, err, "members");
  }
};

export const getMemberDetail = async (req, res) => {
  try {
    const scheme = await requireScheme(req, res);
    if (!scheme) return;
    if (!UUID_RE.test(req.params.record_id || ""))
      return res
        .status(400)
        .json({ success: false, error: "That member id isn't valid." });
    const member = await getMember(req.user.user_id, req.params.record_id);
    if (!member)
      return res
        .status(404)
        .json({ success: false, error: "Member not found." });
    return res.json({ success: true, member });
  } catch (err) {
    return fail(res, err, "member");
  }
};

/** Without confirm: checks and shows what would be saved. With confirm: saves. */
export const addMember = async (req, res) => {
  try {
    const scheme = await requireScheme(req, res);
    if (!scheme) return;
    assertActive(scheme);
    const b = req.body || {};
    const actor = ownerActor();
    const plan = await planJoin(
      req.user.user_id,
      scheme,
      {
        name: b.name,
        phone: b.phone,
        monthly_amount: b.monthly_amount,
        purity: b.purity,
        due_day: b.due_day,
        start_date: b.start_date,
        tenure_months: b.tenure_months,
        whatsapp_consent: b.whatsapp_consent === true,
      },
      actor,
    );
    if (b.confirm !== true) {
      return res.json({
        success: true,
        preview: true,
        text: plan.text,
        member: plan.member,
        dues: plan.dues,
      });
    }
    const saved = await createMember(req.user.user_id, scheme, plan, actor, {
      source: "dashboard",
    });
    return res.status(201).json({ success: true, saved });
  } catch (err) {
    return fail(res, err, "addMember");
  }
};

export const getRates = async (req, res) => {
  try {
    const scheme = await requireScheme(req, res);
    if (!scheme) return;
    const current = await currentValues(req.user.user_id, scheme.settings);
    const history = await valueHistory(req.user.user_id, {
      key: req.query.key ? String(req.query.key) : null,
      limit: Number(req.query.limit) || 50,
      offset: Math.max(Number(req.query.offset) || 0, 0),
    });
    return res.json({ success: true, ...current, history });
  } catch (err) {
    return fail(res, err, "rates");
  }
};

/**
 * Without confirm: checks and shows what would be saved (with a warning when
 * a value is far from the last one). With confirm: saves; a flagged value
 * also needs acknowledge_big_change = true.
 */
export const setRates = async (req, res) => {
  try {
    const scheme = await requireScheme(req, res);
    if (!scheme) return;
    assertActive(scheme);
    const b = req.body || {};
    const actor = ownerActor();
    const plan = await planSetValues(
      req.user.user_id,
      { values: b.values, date: b.date || null },
      actor,
      scheme.settings,
    );
    if (b.confirm !== true) {
      return res.json({
        success: true,
        preview: true,
        text: plan.text,
        date: plan.date,
        big_change: plan.big_change,
        items: plan.items,
      });
    }
    if (plan.big_change && b.acknowledge_big_change !== true) {
      return res.status(409).json({
        success: false,
        error:
          "One of the rates is far from the last one. Please check it and confirm again.",
        code: "BIG_CHANGE",
        text: plan.text,
        items: plan.items,
      });
    }
    const rows = await saveSetValues(req.user.user_id, plan, actor, {
      source: "dashboard",
    });
    // Phase 9: payments that were waiting for this day's rate are booked now.
    let booked = 0;
    try {
      booked = await bookWaitingAfterRate(req.user.user_id, rows);
    } catch (err) {
      console.error(
        "❌ ops scheme booking waiting payments:",
        err?.message || err,
      );
    }
    return res
      .status(201)
      .json({ success: true, saved: rows, waiting_payments_booked: booked });
  } catch (err) {
    return fail(res, err, "setRates");
  }
};

// ── Phase 9: the gold ledger ────────────────────────────────────────────────
// Same rules as the chat tools: without confirm = a preview (nothing saved);
// with confirm = saved. request_id (a uuid the page makes when it shows the
// preview) makes a double click save only once.

function recordIdOrFail(req, res) {
  if (!UUID_RE.test(req.params.record_id || "")) {
    res
      .status(400)
      .json({ success: false, error: "That member id isn't valid." });
    return null;
  }
  return req.params.record_id;
}

function requestIdOrFail(b, res) {
  if (!UUID_RE.test(String(b.request_id || ""))) {
    res.status(400).json({
      success: false,
      error: "Please check the details again before saving.",
      code: "REQUEST_ID_REQUIRED",
    });
    return null;
  }
  return b.request_id;
}

/** The member's ledger: every line, totals, payments waiting for a rate. */
export const getMemberLedger = async (req, res) => {
  try {
    const scheme = await requireScheme(req, res);
    if (!scheme) return;
    const id = recordIdOrFail(req, res);
    if (!id) return;
    const v = await getLedgerView(req.user.user_id, scheme, id);
    return res.json({
      success: true,
      ...v,
      test_mode: scheme.system.mode === "test",
      can_correct: true, // the dashboard is the owner's
    });
  } catch (err) {
    return fail(res, err, "ledger");
  }
};

/** Test payment (test mode only). */
export const addTestPayment = async (req, res) => {
  try {
    const scheme = await requireScheme(req, res);
    if (!scheme) return;
    assertActive(scheme);
    const id = recordIdOrFail(req, res);
    if (!id) return;
    const b = req.body || {};
    const actor = ownerActor();
    const plan = await planTestPayment(req.user.user_id, scheme, actor, {
      member: id,
      amount: b.amount,
      date: b.date,
      instalment: b.instalment,
    });
    if (b.confirm !== true) {
      return res.json({
        success: true,
        preview: true,
        text: plan.text,
        waiting: !plan.rate,
        units: plan.units,
        rate: plan.rate ? Number(plan.rate.value) : null,
        instalment: plan.due?.seq || null,
      });
    }
    const key = requestIdOrFail(b, res);
    if (!key) return;
    const r = await recordTestPayment(
      req.user.user_id,
      plan,
      actor,
      `dash:${key}`,
      {
        source: "dashboard",
      },
    );
    return res.status(201).json({
      success: true,
      booked: r.booked,
      waiting: r.waiting,
      text: r.text,
    });
  } catch (err) {
    return fail(res, err, "testPayment");
  }
};

/** Opening balance for a member who already saved on paper. */
export const addOpeningBalance = async (req, res) => {
  try {
    const scheme = await requireScheme(req, res);
    if (!scheme) return;
    assertActive(scheme);
    const id = recordIdOrFail(req, res);
    if (!id) return;
    const b = req.body || {};
    const actor = ownerActor();
    const plan = await planOpening(req.user.user_id, scheme, actor, {
      member: id,
      grams: b.grams,
      amount: b.amount,
      paid_instalments: b.paid_instalments,
      note: b.note,
    });
    if (b.confirm !== true)
      return res.json({ success: true, preview: true, text: plan.text });
    const key = requestIdOrFail(b, res);
    if (!key) return;
    const r = await applyOpening(req.user.user_id, plan, actor, `dash:${key}`);
    return res.status(201).json({ success: true, saved: true, text: r.text });
  } catch (err) {
    return fail(res, err, "opening");
  }
};

/** Correct one line: a reversing line + (optionally) the right one. */
export const correctLedgerEntry = async (req, res) => {
  try {
    const scheme = await requireScheme(req, res);
    if (!scheme) return;
    assertActive(scheme);
    const id = recordIdOrFail(req, res);
    if (!id) return;
    const b = req.body || {};
    const actor = ownerActor();
    const plan = await planCorrection(req.user.user_id, scheme, actor, {
      member: id,
      line: b.line,
      new_amount: b.new_amount,
      new_grams: b.new_grams,
      reason: b.reason,
    });
    if (b.confirm !== true)
      return res.json({
        success: true,
        preview: true,
        text: plan.text,
        new_total: plan.new_total,
      });
    const key = requestIdOrFail(b, res);
    if (!key) return;
    const r = await applyCorrection(
      req.user.user_id,
      plan,
      actor,
      `dash:${key}`,
    );
    return res
      .status(201)
      .json({ success: true, corrected: true, text: r.text });
  } catch (err) {
    return fail(res, err, "correct");
  }
};
