-- Migration 0060: platform settings belong to the platform, and no attendance in the future
--
-- 1. Some setting keys control the whole platform (ads, retention, help links). An organization
--    could store the same keys for itself. ADMIN and HR can no longer create or change them.
-- 2. Attendance could be entered for any future date. Tomorrow stays allowed, because of time
--    zones ahead of UTC.
--
-- Existing rows are not changed. Works with the Edge Functions before and after this release.
-- Safe to run more than once. Apply by hand in the Supabase SQL Editor (same as 0040-0059).

BEGIN;

-- ── platform settings ───────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.is_platform_setting_key(p_key text)
RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = public
AS $$
  SELECT starts_with(p_key, 'ad_config_')
      OR starts_with(p_key, 'monetag_')
      OR p_key IN ('ad_frame_config', 'guide_help_links',
                   'selfie_retention_days', 'selfie_cleanup_log',
                   'notification_retention_days', 'notification_cleanup_log')
$$;

DROP POLICY IF EXISTS "settings_insert" ON public.settings;
CREATE POLICY "settings_insert" ON public.settings FOR INSERT WITH CHECK (
  public.is_super_admin()
  OR (organization_id = public.auth_org_id() AND public.auth_role() IN ('ADMIN', 'HR')
      AND NOT public.is_platform_setting_key(key))
);

DROP POLICY IF EXISTS "settings_update" ON public.settings;
CREATE POLICY "settings_update" ON public.settings FOR UPDATE USING (
  public.is_super_admin()
  OR (organization_id = public.auth_org_id() AND public.auth_role() IN ('ADMIN', 'HR'))
) WITH CHECK (
  public.is_super_admin()
  OR (organization_id = public.auth_org_id() AND public.auth_role() IN ('ADMIN', 'HR')
      AND NOT public.is_platform_setting_key(key))
);

-- ── attendance dates ────────────────────────────────────────────────────────────────────────
-- Edge functions and cron jobs (service role) have no auth.uid() and are not restricted.
CREATE OR REPLACE FUNCTION public.block_future_attendance()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL
     AND NEW.date > (now() AT TIME ZONE 'UTC')::date + 1
     AND (TG_OP = 'INSERT' OR NEW.date IS DISTINCT FROM OLD.date) THEN
    RAISE EXCEPTION 'Attendance cannot be entered for a future date';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_block_future_attendance ON public.attendance;
CREATE TRIGGER trg_block_future_attendance
  BEFORE INSERT OR UPDATE ON public.attendance
  FOR EACH ROW EXECUTE FUNCTION public.block_future_attendance();

COMMIT;
