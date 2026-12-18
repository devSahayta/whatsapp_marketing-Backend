-- ============================================================================
-- Phase 6 — Message limits + OS Config core
-- Run once in the Supabase SQL editor. Safe to re-run (IF NOT EXISTS / OR REPLACE).
-- Rollback block at the bottom (commented out).
-- ============================================================================

-- ── 1. Business-wide limits and profile (ops_settings) ──────────────────────
-- daily_msg_cap : unprompted messages per staff member / manager per day
--                 (the owner has no cap). Replies to their own messages never count.
-- quiet_start/end : no unprompted messages in this window (business timezone);
--                 urgent ones (escalations, owner alerts) still go.
--                 NULL, or start = end, means no quiet hours.
ALTER TABLE public.ops_settings
  ADD COLUMN IF NOT EXISTS daily_msg_cap integer NOT NULL DEFAULT 10
    CHECK (daily_msg_cap BETWEEN 1 AND 100),
  ADD COLUMN IF NOT EXISTS quiet_start time without time zone DEFAULT '21:00',
  ADD COLUMN IF NOT EXISTS quiet_end   time without time zone DEFAULT '08:00',
  ADD COLUMN IF NOT EXISTS industry text,
  ADD COLUMN IF NOT EXISTS default_language text NOT NULL DEFAULT 'en',
  ADD COLUMN IF NOT EXISTS onboarding_state jsonb NOT NULL DEFAULT '{}'::jsonb;

-- ── 2. Per-person overrides (ops_staff). NULL = use the business default. ───
-- quiet_start = quiet_end (e.g. both 00:00) means "no quiet hours for this person".
ALTER TABLE public.ops_staff
  ADD COLUMN IF NOT EXISTS daily_msg_cap integer
    CHECK (daily_msg_cap IS NULL OR daily_msg_cap BETWEEN 1 AND 100),
  ADD COLUMN IF NOT EXISTS quiet_start time without time zone,
  ADD COLUMN IF NOT EXISTS quiet_end   time without time zone;

-- ── 3. Feature switches. Only changes are stored; no row = registry default. ─
CREATE TABLE IF NOT EXISTS public.ops_features (
  feature_id    uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_user_id text NOT NULL,
  feature_key   text NOT NULL,
  enabled       boolean NOT NULL,
  config        jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled_at    timestamp with time zone,
  enabled_by    text,
  created_at    timestamp with time zone NOT NULL DEFAULT now(),
  updated_at    timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT ops_features_pkey PRIMARY KEY (feature_id),
  CONSTRAINT ops_features_owner_fkey FOREIGN KEY (owner_user_id) REFERENCES public.users(user_id),
  CONSTRAINT ops_features_owner_key_uniq UNIQUE (owner_user_id, feature_key)
);
CREATE INDEX IF NOT EXISTS ops_features_owner_created_idx
  ON public.ops_features (owner_user_id, created_at);
ALTER TABLE public.ops_features ENABLE ROW LEVEL SECURITY;

-- ── 4. Daily message counters, one row per person per day ──────────────────
-- Keyed on the WhatsApp number (not staff_id) so the owner fits too.
CREATE TABLE IF NOT EXISTS public.ops_msg_counters (
  owner_user_id text NOT NULL,
  wa_id         text NOT NULL,
  day           date NOT NULL,
  staff_id      uuid,
  sent_count    integer NOT NULL DEFAULT 0,
  held_count    integer NOT NULL DEFAULT 0,
  created_at    timestamp with time zone NOT NULL DEFAULT now(),
  updated_at    timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT ops_msg_counters_pkey PRIMARY KEY (owner_user_id, wa_id, day),
  CONSTRAINT ops_msg_counters_owner_fkey FOREIGN KEY (owner_user_id) REFERENCES public.users(user_id),
  CONSTRAINT ops_msg_counters_staff_fkey FOREIGN KEY (staff_id) REFERENCES public.ops_staff(staff_id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS ops_msg_counters_owner_created_idx
  ON public.ops_msg_counters (owner_user_id, created_at);
ALTER TABLE public.ops_msg_counters ENABLE ROW LEVEL SECURITY;

-- Takes one message from today's allowance in a single step, so two sends at
-- the same moment can never both pass the cap. p_cap NULL = no cap.
-- Returns true if the message may be sent now.
CREATE OR REPLACE FUNCTION public.ops_msg_take(
  p_owner text, p_wa_id text, p_day date, p_staff uuid, p_cap integer
) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
  v_count integer;
BEGIN
  INSERT INTO public.ops_msg_counters (owner_user_id, wa_id, day, staff_id, sent_count)
  VALUES (p_owner, p_wa_id, p_day, p_staff, 0)
  ON CONFLICT (owner_user_id, wa_id, day) DO NOTHING;

  UPDATE public.ops_msg_counters
     SET sent_count = sent_count + 1, updated_at = now()
   WHERE owner_user_id = p_owner AND wa_id = p_wa_id AND day = p_day
     AND (p_cap IS NULL OR sent_count < p_cap)
  RETURNING sent_count INTO v_count;

  RETURN v_count IS NOT NULL;
END;
$$;

-- Counts a held message (for the owner summary: "2 messages held today").
CREATE OR REPLACE FUNCTION public.ops_msg_note_held(
  p_owner text, p_wa_id text, p_day date, p_staff uuid
) RETURNS void
LANGUAGE sql AS $$
  INSERT INTO public.ops_msg_counters (owner_user_id, wa_id, day, staff_id, held_count)
  VALUES (p_owner, p_wa_id, p_day, p_staff, 1)
  ON CONFLICT (owner_user_id, wa_id, day)
  DO UPDATE SET held_count = public.ops_msg_counters.held_count + 1, updated_at = now();
$$;

-- ── 5. Held instant messages wait in the existing reminders queue ──────────
-- kind 'held' rows carry the full message in payload; held_from = when it was
-- first meant to go. The every-minute job sends them when allowed (no
-- scheduler change needed).
ALTER TABLE public.ops_reminders
  ADD COLUMN IF NOT EXISTS payload jsonb,
  ADD COLUMN IF NOT EXISTS held_from timestamp with time zone;

ALTER TABLE public.ops_reminders DROP CONSTRAINT IF EXISTS ops_reminders_kind_check;
ALTER TABLE public.ops_reminders ADD CONSTRAINT ops_reminders_kind_check
  CHECK (kind = ANY (ARRAY['reminder','escalation','morning','evening','summary','weekly','held']));

-- ── 6. Policy store (used from the HR desk phase on; no screen yet) ─────────
CREATE TABLE IF NOT EXISTS public.ops_documents (
  doc_id        uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_user_id text NOT NULL,
  kind          text NOT NULL DEFAULT 'other'
    CHECK (kind = ANY (ARRAY['hr_policy','price_list','rules','other'])),
  title         text NOT NULL,
  body_text     text,
  storage_path  text,
  file_id       uuid,
  source        text NOT NULL DEFAULT 'typed'
    CHECK (source = ANY (ARRAY['typed','upload'])),
  visible_to    text NOT NULL DEFAULT 'all'
    CHECK (visible_to = ANY (ARRAY['all','managers','owner'])),
  version       integer NOT NULL DEFAULT 1,
  updated_by    text,
  created_at    timestamp with time zone NOT NULL DEFAULT now(),
  updated_at    timestamp with time zone NOT NULL DEFAULT now(),
  deleted_at    timestamp with time zone,
  CONSTRAINT ops_documents_pkey PRIMARY KEY (doc_id),
  CONSTRAINT ops_documents_owner_fkey FOREIGN KEY (owner_user_id) REFERENCES public.users(user_id)
);
CREATE INDEX IF NOT EXISTS ops_documents_owner_created_idx
  ON public.ops_documents (owner_user_id, created_at);
ALTER TABLE public.ops_documents ENABLE ROW LEVEL SECURITY;

-- ── 7. Credit metering columns ─────────────────────────────────────────────
ALTER TABLE public.credit_transactions
  ADD COLUMN IF NOT EXISTS kind text
    CHECK (kind IS NULL OR kind = ANY (ARRAY['ai_step','voice','file','meta_template'])),
  ADD COLUMN IF NOT EXISTS staff_id uuid,
  ADD COLUMN IF NOT EXISTS wm_id uuid,
  ADD COLUMN IF NOT EXISTS wamid text,
  ADD COLUMN IF NOT EXISTS real_cost_rupees numeric(12,4),
  ADD COLUMN IF NOT EXISTS meta_cost_rupees numeric(12,4);

-- ── 8. Meta template fee: every template the Team assistant sends ──────────
-- One row per template sent on the shared number. It is charged ONCE, when
-- Meta's status update says the message is billable, using the category Meta
-- reports for THAT message (so a template Meta moved to "marketing" is
-- charged at the marketing price). UNIQUE wamid = never charged twice.
CREATE TABLE IF NOT EXISTS public.ops_template_sends (
  send_id          uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_user_id    text NOT NULL,
  staff_id         uuid,
  wa_id            text NOT NULL,
  template_name    text NOT NULL,
  wamid            text NOT NULL,
  country          text NOT NULL DEFAULT 'IN',
  status           text NOT NULL DEFAULT 'sent'
    CHECK (status = ANY (ARRAY['sent','charged','not_billable','failed'])),
  pricing_category text,
  billable         boolean,
  rate_rupees      numeric(10,4),
  credits_charged  integer,
  transaction_id   uuid,
  created_at       timestamp with time zone NOT NULL DEFAULT now(),
  charged_at       timestamp with time zone,
  CONSTRAINT ops_template_sends_pkey PRIMARY KEY (send_id),
  CONSTRAINT ops_template_sends_wamid_uniq UNIQUE (wamid),
  CONSTRAINT ops_template_sends_owner_fkey FOREIGN KEY (owner_user_id) REFERENCES public.users(user_id)
);
CREATE INDEX IF NOT EXISTS ops_template_sends_owner_created_idx
  ON public.ops_template_sends (owner_user_id, created_at);
CREATE INDEX IF NOT EXISTS ops_template_sends_pending_idx
  ON public.ops_template_sends (created_at) WHERE status = 'sent';
ALTER TABLE public.ops_template_sends ENABLE ROW LEVEL SECURITY;

-- Meta price per template, by category and country, with history.
-- 'seed' = from Meta's published rate card (starting values below);
-- 'pricing_analytics' = the real average price Meta charged us that day,
-- read every night from the shared WhatsApp account. Newest row wins.
CREATE TABLE IF NOT EXISTS public.ops_meta_rates (
  rate_id      uuid NOT NULL DEFAULT gen_random_uuid(),
  category     text NOT NULL
    CHECK (category = ANY (ARRAY['marketing','utility','authentication','service'])),
  country      text NOT NULL DEFAULT 'IN',
  rate_rupees  numeric(10,4) NOT NULL CHECK (rate_rupees >= 0),
  source       text NOT NULL
    CHECK (source = ANY (ARRAY['seed','pricing_analytics','manual'])),
  effective_on date NOT NULL,
  volume       integer,
  created_at   timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT ops_meta_rates_pkey PRIMARY KEY (rate_id),
  CONSTRAINT ops_meta_rates_uniq UNIQUE (category, country, effective_on, source)
);
CREATE INDEX IF NOT EXISTS ops_meta_rates_lookup_idx
  ON public.ops_meta_rates (category, country, effective_on DESC);
ALTER TABLE public.ops_meta_rates ENABLE ROW LEVEL SECURITY;

-- Starting prices for India (rupees per delivered message). CHECK these
-- against Meta's current rate card before running and change if needed.
INSERT INTO public.ops_meta_rates (category, country, rate_rupees, source, effective_on)
VALUES
  ('marketing',      'IN', 0.7846, 'seed', DATE '2026-01-01'),
  ('utility',        'IN', 0.1150, 'seed', DATE '2026-01-01'),
  ('authentication', 'IN', 0.1150, 'seed', DATE '2026-01-01')
ON CONFLICT (category, country, effective_on, source) DO NOTHING;

-- ============================================================================
-- ROLLBACK (run only to undo Phase 6)
-- ============================================================================
-- DROP TABLE IF EXISTS public.ops_meta_rates;
-- DROP TABLE IF EXISTS public.ops_template_sends;
-- ALTER TABLE public.credit_transactions
--   DROP COLUMN IF EXISTS kind, DROP COLUMN IF EXISTS staff_id, DROP COLUMN IF EXISTS wm_id,
--   DROP COLUMN IF EXISTS wamid, DROP COLUMN IF EXISTS real_cost_rupees,
--   DROP COLUMN IF EXISTS meta_cost_rupees;
-- DROP TABLE IF EXISTS public.ops_documents;
-- DELETE FROM public.ops_reminders WHERE kind = 'held';
-- ALTER TABLE public.ops_reminders DROP CONSTRAINT IF EXISTS ops_reminders_kind_check;
-- ALTER TABLE public.ops_reminders ADD CONSTRAINT ops_reminders_kind_check
--   CHECK (kind = ANY (ARRAY['reminder','escalation','morning','evening','summary','weekly']));
-- ALTER TABLE public.ops_reminders DROP COLUMN IF EXISTS payload, DROP COLUMN IF EXISTS held_from;
-- DROP FUNCTION IF EXISTS public.ops_msg_note_held(text, text, date, uuid);
-- DROP FUNCTION IF EXISTS public.ops_msg_take(text, text, date, uuid, integer);
-- DROP TABLE IF EXISTS public.ops_msg_counters;
-- DROP TABLE IF EXISTS public.ops_features;
-- ALTER TABLE public.ops_staff
--   DROP COLUMN IF EXISTS daily_msg_cap, DROP COLUMN IF EXISTS quiet_start, DROP COLUMN IF EXISTS quiet_end;
-- ALTER TABLE public.ops_settings
--   DROP COLUMN IF EXISTS daily_msg_cap, DROP COLUMN IF EXISTS quiet_start, DROP COLUMN IF EXISTS quiet_end,
--   DROP COLUMN IF EXISTS industry, DROP COLUMN IF EXISTS default_language,
--   DROP COLUMN IF EXISTS onboarding_state;
