-- Migration 0059: registration proof, contact form limits, and selfie folder ownership
--
-- 1. registration_attempts records when a code was really sent and when it was used, so that the
--    final registration step works once per code. The rate-limit check now runs one at a time.
-- 2. The contact form limit no longer depends on values the sender chooses: the database sets id
--    and created, and also limits by network address and in total.
-- 3. The database chooses the id of a new attendance record. Selfie folders are named after that
--    id, so nobody can claim the folder of a deleted record.
--
-- Run this BEFORE deploying the Edge Functions of the same release: register needs the new columns.
-- Safe to run more than once. Apply by hand in the Supabase SQL Editor (same as 0040-0058).

BEGIN;

-- ── client address ──────────────────────────────────────────────────────────────────────────
-- Each proxy appends the address it saw to X-Forwarded-For, so entries on the left can be forged.
-- The last public address is the one our own proxy saw. Keep in step with clientIp() in
-- supabase/functions/register/index.ts.
CREATE OR REPLACE FUNCTION public.client_ip_from_forwarded(p_header text)
RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = public
AS $$
DECLARE
  parts text[] := string_to_array(right(COALESCE(p_header, ''), 500), ',');
  part text;
  addr inet;
BEGIN
  FOR i IN REVERSE COALESCE(array_length(parts, 1), 0)..1 LOOP
    part := regexp_replace(lower(trim(parts[i])), '^::ffff:', '');
    BEGIN
      addr := part::inet;
    EXCEPTION WHEN OTHERS THEN
      RETURN NULL;
    END;
    IF NOT (addr <<= ANY (ARRAY[
      '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '127.0.0.0/8', '169.254.0.0/16',
      '100.64.0.0/10', '::1/128', 'fc00::/7', 'fe80::/10'
    ]::inet[])) THEN
      RETURN host(addr);
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.client_ip_from_forwarded(text) FROM PUBLIC, anon, authenticated;

-- ── registration ────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.registration_attempts
  ADD COLUMN IF NOT EXISTS code_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS used_at      timestamptz;

CREATE OR REPLACE FUNCTION public.check_registration_rate_limit(
  p_email text,
  p_ip    text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_by_email int;
  v_by_ip    int;
BEGIN
  -- Without this, parallel requests all count before any of them is recorded.
  PERFORM pg_advisory_xact_lock(hashtext('registration_rate_limit'));

  SELECT count(*) INTO v_by_email
  FROM public.registration_attempts
  WHERE email = lower(p_email) AND created > now() - interval '1 hour';

  SELECT count(*) INTO v_by_ip
  FROM public.registration_attempts
  WHERE p_ip IS NOT NULL AND ip = p_ip AND created > now() - interval '1 hour';

  INSERT INTO public.registration_attempts (email, ip) VALUES (lower(p_email), p_ip);

  -- 3 attempts/hour per address, 5 attempts/hour per IP (see 0027).
  RETURN v_by_email < 3 AND (p_ip IS NULL OR v_by_ip < 5);
END;
$$;
REVOKE ALL ON FUNCTION public.check_registration_rate_limit(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_registration_rate_limit(text, text) TO service_role;

-- ── contact form ────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.contact_submissions ADD COLUMN IF NOT EXISTS ip text;
CREATE INDEX IF NOT EXISTS idx_contact_submissions_created ON public.contact_submissions (created);

CREATE OR REPLACE FUNCTION public.guard_contact_submission()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  hour_ago timestamptz := now() - interval '1 hour';
  day_ago  timestamptz := now() - interval '1 day';
BEGIN
  NEW.id      := gen_random_uuid();
  NEW.created := now();
  NEW.email   := lower(trim(NEW.email));
  NEW.ip      := public.client_ip_from_forwarded(
    NULLIF(current_setting('request.headers', true), '')::json ->> 'x-forwarded-for');

  IF length(NEW.name) > 100 OR length(NEW.email) > 254
     OR length(NEW.subject) > 200 OR length(NEW.message) > 5000 THEN
    RAISE EXCEPTION 'The message is too long.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('contact_submissions'));

  IF (SELECT count(*) FROM contact_submissions WHERE email = NEW.email AND created > hour_ago) >= 3
     OR (SELECT count(*) FROM contact_submissions WHERE email = NEW.email AND created > day_ago) >= 10
     OR (NEW.ip IS NOT NULL AND (
           (SELECT count(*) FROM contact_submissions WHERE ip = NEW.ip AND created > hour_ago) >= 5
           OR (SELECT count(*) FROM contact_submissions WHERE ip = NEW.ip AND created > day_ago) >= 15))
     -- Everyone together, as a last stop against many addresses at once.
     OR (SELECT count(*) FROM contact_submissions WHERE created > hour_ago) >= 60 THEN
    RAISE EXCEPTION 'Too many messages. Please try again later.';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_contact_submission ON public.contact_submissions;
CREATE TRIGGER trg_guard_contact_submission
  BEFORE INSERT ON public.contact_submissions
  FOR EACH ROW EXECUTE FUNCTION public.guard_contact_submission();

DROP POLICY IF EXISTS "contact_submissions_insert" ON public.contact_submissions;
CREATE POLICY "contact_submissions_insert" ON public.contact_submissions
  FOR INSERT WITH CHECK (honeypot = '');
DROP FUNCTION IF EXISTS public.check_contact_rate_limit(text);

-- ── attendance id ───────────────────────────────────────────────────────────────────────────
-- Edge functions and cron jobs (service role) have no auth.uid() and are not restricted.
CREATE OR REPLACE FUNCTION public.protect_attendance_id()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.id := gen_random_uuid();
  ELSIF NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'An attendance id cannot be changed';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_attendance_id ON public.attendance;
CREATE TRIGGER trg_protect_attendance_id
  BEFORE INSERT OR UPDATE ON public.attendance
  FOR EACH ROW EXECUTE FUNCTION public.protect_attendance_id();

COMMIT;
