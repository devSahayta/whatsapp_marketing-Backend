// services/ops/opsPendingService.js
//
// "Show first, save only after a yes" for things done by chat (Phase 7:
// joining a member, setting the gold rate). Same rule as settings by chat:
//
//   1. The tool is called without confirmed. Nothing is saved. The exact
//      request is remembered for this person for 15 minutes.
//   2. The person says yes in a LATER message and the tool is called again
//      with confirmed = true and the same request. It is saved only if it
//      matches what was shown in an earlier turn, so the AI can never confirm
//      on the person's behalf in the same reply.
//
// Kept in ops_settings.onboarding_state.pending_actions, one entry per
// person and kind.

import { scoped } from "../../utils/scoped.js";

const PENDING_MS = 15 * 60 * 1000;

const actorKey = (actor, kind) =>
  `${kind}:${actor?.staff_id ? `staff:${actor.staff_id}` : actor?.role || "owner"}`;

/**
 * True when the person's own typed message is just a plain yes ("yes",
 * "Yes!", "ok", "haan", "confirm"...). Used so a typed yes saves what was
 * shown in an EARLIER message even when the AI forgets to pass confirmed.
 * Anything longer or mixed ("yes but make it 4000") is not a plain yes.
 */
const YES_RE =
  /^(?:yes|yes please|yess+|yeah|yep|y|ok|okay|ok confirm|confirm|confirmed|save|save it|go ahead|haan|haa|han|ha|haan ji|ji|ji haan|theek hai|thik hai|kar do|ho gaya)$/;
export function isTypedYes(text) {
  if (typeof text !== "string") return false;
  const t = text
    .toLowerCase()
    .replace(/[\s.!,*👍✅]+$/u, "")
    .replace(/^[\s*]+/, "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > 0 && t.length <= 20 && YES_RE.test(t);
}

/** A stable text for "the same request" (ignores key order). */
export function signature(obj) {
  const sort = (v) =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, sort(v[k])]),
          )
        : v;
  return JSON.stringify(sort(obj));
}

async function readState(owner_user_id) {
  const { data, error } = await scoped(owner_user_id)
    .select("ops_settings", "onboarding_state")
    .maybeSingle();
  if (error) throw error;
  return data?.onboarding_state || {};
}

async function writeState(owner_user_id, state) {
  const { error } = await scoped(owner_user_id).update("ops_settings", {
    onboarding_state: state,
  });
  if (error) throw error;
}

/** Remember what was shown to this person. */
export async function rememberPending(owner_user_id, actor, kind, sig, turnId) {
  const state = await readState(owner_user_id);
  const pending = { ...(state.pending_actions || {}) };
  const old = pending[actorKey(actor, kind)];
  // The same request was already shown in an EARLIER message and is still
  // fresh: keep that one. Otherwise the AI showing the preview again in the
  // "yes" message would make the yes look like it came in the same message,
  // and the person would be asked to confirm again and again.
  if (
    old &&
    old.sig === sig &&
    Date.now() - new Date(old.at).getTime() < PENDING_MS &&
    (!turnId || old.turn !== turnId)
  )
    return;
  pending[actorKey(actor, kind)] = {
    sig,
    turn: turnId || null,
    at: new Date().toISOString(),
  };
  await writeState(owner_user_id, { ...state, pending_actions: pending });
}

/**
 * True (once) only if exactly this request was shown to this person in an
 * EARLIER message, less than 15 minutes ago.
 */
export async function takePending(owner_user_id, actor, kind, sig, turnId) {
  const state = await readState(owner_user_id);
  const pending = { ...(state.pending_actions || {}) };
  const key = actorKey(actor, kind);
  const p = pending[key];
  const ok =
    p &&
    p.sig === sig &&
    Date.now() - new Date(p.at).getTime() < PENDING_MS &&
    (!turnId || p.turn !== turnId);
  if (!ok) return false;
  delete pending[key];
  await writeState(owner_user_id, { ...state, pending_actions: pending });
  return true;
}
