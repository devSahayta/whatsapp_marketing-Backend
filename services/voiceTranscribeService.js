// services/voiceTranscribeService.js
//
// Voice notes for the Team assistant: download the audio from WhatsApp and turn
// it into text. Nothing here talks to the AI model or to credits; it only
// returns { text, seconds, provider, realRupees } or throws a VoiceError with a
// short `reason` the caller turns into a friendly message.
//
// Safe by design:
//   * limits on file size and length (nothing huge is ever sent to a provider),
//   * timeouts + one retry on temporary failures,
//   * a second provider is tried if the first one fails,
//   * the audio is only held in memory for the request and is never stored,
//   * logs hold numbers only (seconds, characters, cost), never the words said.
//
// Providers (set the key in the environment to enable):
//   ELEVENLABS_API_KEY  ->  ElevenLabs Scribe (default, best for Indian languages)
//   OPENAI_API_KEY      ->  OpenAI gpt-transcribe (used as the fallback)

import { currentChannel } from "./ops/opsChannelService.js";
import { USD_TO_INR_RATE } from "../config/creditConfig.js";

const GRAPH_BASE = "https://graph.facebook.com/v21.0";

const num = (v, d) =>
  Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d;
const cfg = () => ({
  maxSeconds: num(process.env.OPS_VOICE_MAX_SECONDS, 120),
  maxBytes: num(process.env.OPS_VOICE_MAX_BYTES, 1.5 * 1024 * 1024),
  // Only used when a provider does not tell us the length of the audio.
  bytesPerSecond: num(process.env.OPS_VOICE_BYTES_PER_SECOND, 4000),
  elevenModel: process.env.ELEVENLABS_STT_MODEL || "scribe_v2",
  elevenUsdPerHour: num(process.env.ELEVENLABS_STT_USD_PER_HOUR, 0.25),
  openaiModel: process.env.OPENAI_STT_MODEL || "gpt-transcribe",
  openaiUsdPerHour: num(process.env.OPENAI_STT_USD_PER_HOUR, 0.27),
  preferred: String(
    process.env.VOICE_STT_PROVIDER || "elevenlabs",
  ).toLowerCase(),
});

export class VoiceError extends Error {
  constructor(reason, detail) {
    super(detail || reason);
    this.reason = reason; // too_big | too_long | unclear | download_failed | unavailable
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Download from WhatsApp ───────────────────────────────────────────────────

/**
 * Downloads one audio message from Meta, with the token of the number it was
 * sent to (Phase 8: the shared assistant number or a business's own number).
 */
export async function fetchWhatsAppAudio(mediaId) {
  const token = currentChannel().token;
  if (!token || !mediaId)
    throw new VoiceError("download_failed", "missing token or media id");
  const { maxBytes } = cfg();
  const auth = { Authorization: `Bearer ${token}` };
  try {
    const metaRes = await fetch(
      `${GRAPH_BASE}/${encodeURIComponent(mediaId)}`,
      {
        headers: auth,
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!metaRes.ok) throw new Error(`media lookup ${metaRes.status}`);
    const meta = await metaRes.json();
    if (!meta?.url) throw new Error("no media url");
    if (Number(meta.file_size) > maxBytes) throw new VoiceError("too_big");

    const fileRes = await fetch(meta.url, {
      headers: auth,
      signal: AbortSignal.timeout(20000),
    });
    if (!fileRes.ok) throw new Error(`media download ${fileRes.status}`);
    const buffer = Buffer.from(await fileRes.arrayBuffer());
    if (buffer.byteLength > maxBytes) throw new VoiceError("too_big");
    if (buffer.byteLength < 200) throw new VoiceError("unclear");
    return {
      buffer,
      mimeType: String(
        meta.mime_type || fileRes.headers.get("content-type") || "audio/ogg",
      ),
      sizeBytes: buffer.byteLength,
    };
  } catch (err) {
    if (err instanceof VoiceError) throw err;
    throw new VoiceError("download_failed", err.message);
  }
}

// ── Providers ────────────────────────────────────────────────────────────────

function fileNameFor(mime) {
  const m = mime.toLowerCase();
  if (m.includes("ogg") || m.includes("opus")) return "voice.ogg";
  if (m.includes("mpeg") || m.includes("mp3")) return "voice.mp3";
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac"))
    return "voice.m4a";
  if (m.includes("amr")) return "voice.amr";
  if (m.includes("wav")) return "voice.wav";
  return "voice.ogg";
}

class ProviderHttpError extends Error {
  constructor(status) {
    super(`provider http ${status}`);
    this.status = status;
  }
}

async function callElevenLabs(audio) {
  const c = cfg();
  const form = new FormData();
  form.append("model_id", c.elevenModel);
  form.append("tag_audio_events", "false");
  form.append("diarize", "false");
  form.append("timestamps_granularity", "word");
  form.append(
    "file",
    new Blob([audio.buffer], {
      type: audio.mimeType.split(";")[0] || "audio/ogg",
    }),
    fileNameFor(audio.mimeType),
  );
  const res = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
    method: "POST",
    headers: { "xi-api-key": process.env.ELEVENLABS_API_KEY },
    body: form,
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new ProviderHttpError(res.status);
  const data = await res.json();
  const words = Array.isArray(data.words) ? data.words : [];
  const seconds = words.reduce((mx, w) => Math.max(mx, Number(w?.end) || 0), 0);
  return {
    text: data.text,
    seconds: seconds > 0 ? seconds : null,
    languageCode: data.language_code || null,
    usdPerHour: c.elevenUsdPerHour,
  };
}

async function callOpenAI(audio) {
  const c = cfg();
  const form = new FormData();
  form.append("model", c.openaiModel);
  form.append(
    "file",
    new Blob([audio.buffer], {
      type: audio.mimeType.split(";")[0] || "audio/ogg",
    }),
    fileNameFor(audio.mimeType),
  );
  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    body: form,
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new ProviderHttpError(res.status);
  const data = await res.json();
  return {
    text: data.text,
    seconds: null, // OpenAI does not return the length; estimated from file size
    languageCode: data.languages?.[0]?.code || null,
    usdPerHour: c.openaiUsdPerHour,
  };
}

const PROVIDERS = {
  elevenlabs: {
    call: callElevenLabs,
    key: () => process.env.ELEVENLABS_API_KEY,
  },
  openai: { call: callOpenAI, key: () => process.env.OPENAI_API_KEY },
};

/** Provider order: the preferred one first (if it has a key), then the other. */
function providerOrder() {
  const first = PROVIDERS[cfg().preferred] ? cfg().preferred : "elevenlabs";
  return [first, ...Object.keys(PROVIDERS).filter((p) => p !== first)].filter(
    (p) => PROVIDERS[p].key(),
  );
}

/** One provider, with a single retry on temporary problems (network, 429, 5xx). */
async function tryProvider(name, audio) {
  const p = PROVIDERS[name];
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await p.call(audio);
    } catch (err) {
      const status = err?.status;
      const temporary = !status || status === 429 || status >= 500;
      if (!temporary || attempt === 2) throw err;
      await sleep(400);
    }
  }
  throw new Error("unreachable");
}

// ── Main entry ───────────────────────────────────────────────────────────────

/**
 * Turns the audio message into text.
 * @returns {{ text, seconds, provider, languageCode, realRupees }}
 * @throws {VoiceError}
 */
export async function transcribeWhatsAppAudio(message) {
  const started = Date.now();
  const c = cfg();
  const order = providerOrder();
  if (!order.length)
    throw new VoiceError(
      "unavailable",
      "no speech-to-text provider configured",
    );

  const audio = await fetchWhatsAppAudio(message?.audio?.id);

  let out = null;
  let used = null;
  for (const name of order) {
    try {
      out = await tryProvider(name, audio);
      used = name;
      break;
    } catch (err) {
      console.error(
        `[OpsVoice] ${name} failed (${err?.status || err?.message || "error"})`,
      );
    }
  }
  if (!out) throw new VoiceError("unavailable", "all providers failed");

  const text = String(out.text || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1000);
  const seconds = Math.max(
    1,
    out.seconds || Math.round(audio.sizeBytes / c.bytesPerSecond),
  );
  if (seconds > c.maxSeconds * 1.1) throw new VoiceError("too_long");
  if (!text) throw new VoiceError("unclear");

  const realRupees = (seconds / 3600) * out.usdPerHour * USD_TO_INR_RATE;
  console.log(
    `[OpsVoice] provider=${used} seconds=${seconds.toFixed(1)} bytes=${audio.sizeBytes} ` +
      `chars=${text.length} lang=${out.languageCode || "?"} realCost=₹${realRupees.toFixed(4)} ms=${Date.now() - started}`,
  );
  return {
    text,
    seconds,
    provider: used,
    languageCode: out.languageCode,
    realRupees,
  };
}

/** The short, friendly line for each failure (no technical words). */
export function voiceFailureMessage(reason, maxSeconds = cfg().maxSeconds) {
  switch (reason) {
    case "too_big":
    case "too_long":
      return `That voice note is a bit long for me. Please keep it under ${Math.round(maxSeconds / 60)} minutes, or type it.`;
    case "unclear":
      return "I couldn't make out that voice note. Please send it again a little closer to the phone, or type it.";
    default:
      return "I couldn't process that voice note right now. Please type it, or try again in a moment.";
  }
}
