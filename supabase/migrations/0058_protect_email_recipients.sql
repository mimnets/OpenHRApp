-- Migration 0058: protect who receives platform email, and what is stored about it
--
-- 1. profiles.email is where platform mail goes, so it must be the sign-in address. Only the sync
--    from auth.users (0013) or a SUPER_ADMIN may change it. Existing differences are corrected.
-- 2. email_events records each notification once, so that a repeated request sends nothing.
-- 3. reports_queue: only ADMIN and HR read their organization's rows, and only a SUPER_ADMIN reads
--    bulk campaigns. The message text of past campaigns is removed.
--
-- Run this BEFORE deploying the Edge Functions of the same release: they need email_events.
-- Safe to run more than once. Apply by hand in the Supabase SQL Editor (same as 0040-0057).

BEGIN;

-- ── profiles.email ──────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.protect_profile_email()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NEW.email IS DISTINCT FROM OLD.email
     AND auth.uid() IS NOT NULL AND NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'The email address follows the sign-in address and cannot be edited here';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_profile_email ON public.profiles;
CREATE TRIGGER trg_protect_profile_email
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_profile_email();

UPDATE public.profiles p SET email = u.email
FROM auth.users u
WHERE u.id = p.id AND u.email IS NOT NULL AND p.email IS DISTINCT FROM u.email;

-- ── one notification per event ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.email_events (
  event_key       text PRIMARY KEY,
  organization_id uuid REFERENCES public.organizations(id) ON DELETE CASCADE,
  caller_id       uuid,
  created         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_events_caller_idx ON public.email_events (caller_id, created DESC);

-- No policies: only the Edge Functions (service role) use this table.
ALTER TABLE public.email_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.email_events FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.email_events TO service_role;

-- ── reports_queue ───────────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "reports_queue_select" ON public.reports_queue;
CREATE POLICY "reports_queue_select" ON public.reports_queue FOR SELECT USING (
  public.is_super_admin()
  OR (
    organization_id = public.auth_org_id()
    AND public.auth_role() IN ('ADMIN', 'HR')
    AND COALESCE(type, '') NOT LIKE 'BULK\_CAMPAIGN\_%'
  )
);

UPDATE public.reports_queue SET message = NULL
WHERE type LIKE 'BULK\_CAMPAIGN\_%' AND message IS NOT NULL;

COMMIT;
