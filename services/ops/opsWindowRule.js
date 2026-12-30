// services/ops/opsWindowRule.js
//
// Phase 8: WhatsApp's 24-hour rule, in one place.
//
// A normal (free-text, image) message may only go to someone who wrote to
// THIS number in the last 24 hours. Outside that window only an approved
// template can be sent. We keep the time of their last message on their link
// (samvaadik_wa_links.last_inbound_at, per channel), with one hour of margin
// so a message is never sent right at the edge.
//
// Meta usually ACCEPTS a text outside the window and fails it later (webhook
// error 131047), so the send result can't be trusted: the recorded time
// decides. No recorded time = closed (a template always works).

export const WINDOW_MS = 23 * 60 * 60 * 1000;

export function isWindowOpen(lastInboundAt, now = Date.now()) {
  if (!lastInboundAt) return false;
  const t = new Date(lastInboundAt).getTime();
  return Number.isFinite(t) && now - t < WINDOW_MS;
}

/**
 * How to reach someone: "text" (window open and we have text), "template"
 * (we have a template), or null (nothing allowed).
 */
export function sendKind({ lastInboundAt, hasText, hasTemplate, now = Date.now() }) {
  if (hasText && isWindowOpen(lastInboundAt, now)) return "text";
  if (hasTemplate) return "template";
  return null;
}
