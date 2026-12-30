-- ============================================================================
-- Phase 8 — Per-business WhatsApp channel
-- Run once in the Supabase SQL editor. Safe to re-run.
-- Rollback block at the bottom (commented out).
--
-- Nothing changes for any business until one is switched to its own number:
-- every existing link is put on the shared Samvaadik (Sahayta) channel.
-- ============================================================================

-- ── 1. Channels ─────────────────────────────────────────────────────────────
-- One row for the shared Samvaadik number (fixed id, owner_user_id NULL; its
-- number and token stay in the ASSISTANT_* env vars), plus one row per
-- business that uses its own number.
--   mode                   : shared | own
--   wa_account_id          : the business's whatsapp_accounts row (token, WABA)
--   phone_number_id        : the number the team talks to (2a: a second number
--                            in the business's WABA; 2b: the customer number)
--   shares_customer_number : true = 2b (customers write to it too; only known
--                            team members go to the team assistant)
--   status                 : draft             number chosen, nothing sent to Meta
--                            templates_pending templates submitted, waiting for Meta
--                            ready             all templates approved, not switched yet
--                            live              the team uses this number
--                            off               switched back to the shared number
--                            error             something needs the owner (see last_error)
CREATE TABLE IF NOT EXISTS public.ops_channels (
  channel_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id text UNIQUE REFERENCES public.users(user_id),
  mode text NOT NULL DEFAULT 'own' CHECK (mode IN ('shared', 'own')),
  wa_account_id uuid REFERENCES public.whatsapp_accounts(wa_id),
  phone_number_id text UNIQUE,
  display_number text,
  display_name text,
  shares_customer_number boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'templates_pending', 'ready', 'live', 'off', 'error')),
  templates_status text NOT NULL DEFAULT 'none'
    CHECK (templates_status IN ('none', 'pending', 'approved', 'rejected')),
  last_error text,
  owner_told_at timestamptz,
  activated_at timestamptz,
  switched_back_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.ops_channels (channel_id, owner_user_id, mode, status, templates_status, display_name)
VALUES ('00000000-0000-0000-0000-000000000001', NULL, 'shared', 'live', 'approved', 'Sahayta')
ON CONFLICT (channel_id) DO NOTHING;

-- ── 2. Links belong to a channel ────────────────────────────────────────────
-- The same person can now be linked once PER CHANNEL (staff in business A on
-- A's number and in business B on B's number). 'pending' = asked to move to a
-- new number, has not replied YES yet (their old link keeps working).
ALTER TABLE public.samvaadik_wa_links
  ADD COLUMN IF NOT EXISTS channel_id uuid NOT NULL
    DEFAULT '00000000-0000-0000-0000-000000000001'
    REFERENCES public.ops_channels(channel_id);

DO $$
DECLARE c record;
BEGIN
  -- drop UNIQUE(wa_id), whatever it is called
  FOR c IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'samvaadik_wa_links'
      AND con.contype = 'u'
      AND array_length(con.conkey, 1) = 1
      AND con.conkey[1] = (
        SELECT attnum FROM pg_attribute
        WHERE attrelid = rel.oid AND attname = 'wa_id')
  LOOP
    EXECUTE format('ALTER TABLE public.samvaadik_wa_links DROP CONSTRAINT %I', c.conname);
  END LOOP;

  -- the old status check (active / unlinked)
  FOR c IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    WHERE rel.relname = 'samvaadik_wa_links'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) ILIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE public.samvaadik_wa_links DROP CONSTRAINT %I', c.conname);
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'samvaadik_wa_links_channel_wa_key') THEN
    ALTER TABLE public.samvaadik_wa_links
      ADD CONSTRAINT samvaadik_wa_links_channel_wa_key UNIQUE (channel_id, wa_id);
  END IF;
END $$;

ALTER TABLE public.samvaadik_wa_links
  ADD CONSTRAINT samvaadik_wa_links_status_check
    CHECK (status IN ('active', 'unlinked', 'pending')) NOT VALID;
ALTER TABLE public.samvaadik_wa_links VALIDATE CONSTRAINT samvaadik_wa_links_status_check;

CREATE INDEX IF NOT EXISTS samvaadik_wa_links_channel_bsuid_idx
  ON public.samvaadik_wa_links (channel_id, bsuid) WHERE bsuid IS NOT NULL;
CREATE INDEX IF NOT EXISTS samvaadik_wa_links_user_channel_idx
  ON public.samvaadik_wa_links (user_id, channel_id, status);

-- ── 3. Which team template is approved on which channel ────────────────────
-- The shared channel needs no rows (its templates were made by hand).
--   template_key     : key in config/opsTemplates.js (= the template name)
--   meta_template_id : Meta's id, matched by the template status webhook
--   status           : submitted | approved | rejected | paused | disabled | failed
CREATE TABLE IF NOT EXISTS public.ops_template_registry (
  registry_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id text REFERENCES public.users(user_id),
  channel_id uuid NOT NULL REFERENCES public.ops_channels(channel_id),
  template_key text NOT NULL,
  name text NOT NULL,
  language text NOT NULL DEFAULT 'en_US',
  category text,
  meta_template_id text,
  wt_id uuid REFERENCES public.whatsapp_templates(wt_id),
  status text NOT NULL DEFAULT 'submitted'
    CHECK (status IN ('submitted', 'approved', 'rejected', 'paused', 'disabled', 'failed')),
  reason text,
  version integer NOT NULL DEFAULT 1,
  active boolean NOT NULL DEFAULT true,
  submitted_at timestamptz,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ops_template_registry_unique UNIQUE (channel_id, template_key, language)
);
CREATE INDEX IF NOT EXISTS ops_template_registry_meta_idx
  ON public.ops_template_registry (meta_template_id);

-- ── 4. Outbox: messages waiting for a template to be approved ──────────────
CREATE TABLE IF NOT EXISTS public.ops_outbox (
  outbox_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id text NOT NULL REFERENCES public.users(user_id),
  channel_id uuid REFERENCES public.ops_channels(channel_id),
  staff_id uuid REFERENCES public.ops_staff(staff_id),
  contact_id uuid REFERENCES public.ops_contacts(contact_id),
  wa_id text NOT NULL,
  template_key text NOT NULL,
  params jsonb NOT NULL DEFAULT '[]'::jsonb,
  payloads jsonb NOT NULL DEFAULT '[]'::jsonb,
  header_image_id text,
  text_twin text,
  status text NOT NULL DEFAULT 'waiting'
    CHECK (status IN ('waiting', 'sent', 'expired', 'cancelled', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  last_error text,
  wamid text,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '48 hours')
);
CREATE INDEX IF NOT EXISTS ops_outbox_waiting_idx
  ON public.ops_outbox (channel_id, template_key) WHERE status = 'waiting';

-- ── 5. Template sends remember their channel (own number = Meta bills the
--      business, so we never charge the Meta fee for those) ────────────────
ALTER TABLE public.ops_template_sends
  ADD COLUMN IF NOT EXISTS channel_id uuid REFERENCES public.ops_channels(channel_id);

-- ── 6. Switch the feature on for a business (we do this by hand) ───────────
-- INSERT INTO public.ops_features (owner_user_id, feature_key, enabled, enabled_at, enabled_by)
-- VALUES ('<owner user_id>', 'own_channel', true, now(), 'samvaadik')
-- ON CONFLICT (owner_user_id, feature_key) DO UPDATE SET enabled = true, updated_at = now();

-- ============================================================================
-- Rollback (only if no business has gone live on its own number):
-- ALTER TABLE public.ops_template_sends DROP COLUMN IF EXISTS channel_id;
-- DROP TABLE IF EXISTS public.ops_outbox;
-- DROP TABLE IF EXISTS public.ops_template_registry;
-- DELETE FROM public.samvaadik_wa_links WHERE channel_id <> '00000000-0000-0000-0000-000000000001';
-- ALTER TABLE public.samvaadik_wa_links DROP CONSTRAINT IF EXISTS samvaadik_wa_links_channel_wa_key;
-- ALTER TABLE public.samvaadik_wa_links DROP CONSTRAINT IF EXISTS samvaadik_wa_links_status_check;
-- ALTER TABLE public.samvaadik_wa_links ADD CONSTRAINT samvaadik_wa_links_wa_id_key UNIQUE (wa_id);
-- ALTER TABLE public.samvaadik_wa_links ADD CONSTRAINT samvaadik_wa_links_status_check CHECK (status IN ('active','unlinked'));
-- ALTER TABLE public.samvaadik_wa_links DROP COLUMN IF EXISTS channel_id;
-- DROP TABLE IF EXISTS public.ops_channels;
-- ============================================================================
