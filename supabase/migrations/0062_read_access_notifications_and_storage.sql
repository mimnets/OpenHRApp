-- Migration 0062: read access, notifications, upgrade requests, announcements and storage
--
-- 1. Salary, mobile, emergency contact and location move from profiles to profile_private, which
--    only the person, ADMIN/HR and Super Admins can read. Colleagues keep the directory fields.
--    Writes to the old columns still work: a trigger moves the values.
-- 2. Notifications, upgrade requests and announcements check who writes them and for whom.
-- 3. Storage: fixed file names, no public listing of logos, receipts only for ADMIN/HR.
-- 4. Check-in photos are deleted by one job only, and leftover photos are linked again so that
--    this job can find them.
--
-- Edge functions (service role), pg_cron and the SQL Editor have no auth.uid() and are not
-- restricted by the triggers.
--
-- Run this BEFORE the app version of the same release goes online.
-- Safe to run more than once. Apply by hand in the Supabase SQL Editor (same as 0040-0061).

BEGIN;

-- ── private profile fields ──────────────────────────────────────────────────────────────────
-- The key is checked at commit, because the profiles trigger writes this row before the profile.
CREATE TABLE IF NOT EXISTS public.profile_private (
  id                uuid PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE
                    DEFERRABLE INITIALLY DEFERRED,
  organization_id   uuid REFERENCES public.organizations(id) ON DELETE SET NULL,
  salary            numeric,
  mobile            text,
  emergency_contact text,
  location          text,
  updated           timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.profile_private ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.profile_private FROM anon;
GRANT SELECT, INSERT, UPDATE ON public.profile_private TO authenticated;
GRANT ALL ON public.profile_private TO service_role;

DROP POLICY IF EXISTS "profile_private_select" ON public.profile_private;
CREATE POLICY "profile_private_select" ON public.profile_private FOR SELECT USING (
  public.is_super_admin()
  OR id = auth.uid()
  OR (public.auth_role() IN ('ADMIN', 'HR')
      AND public.storage_profile_org(id::text) = public.auth_org_id())
);
DROP POLICY IF EXISTS "profile_private_insert" ON public.profile_private;
CREATE POLICY "profile_private_insert" ON public.profile_private FOR INSERT WITH CHECK (
  public.is_super_admin()
  OR (public.auth_role() IN ('ADMIN', 'HR')
      AND public.storage_profile_org(id::text) = public.auth_org_id())
);
DROP POLICY IF EXISTS "profile_private_update" ON public.profile_private;
CREATE POLICY "profile_private_update" ON public.profile_private FOR UPDATE USING (
  public.is_super_admin()
  OR (public.auth_role() IN ('ADMIN', 'HR')
      AND public.storage_profile_org(id::text) = public.auth_org_id())
);

-- The organization always comes from the profile, never from the caller.
CREATE OR REPLACE FUNCTION public.stamp_profile_private()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE profile_org uuid;
BEGIN
  SELECT organization_id INTO profile_org FROM profiles WHERE id = NEW.id;
  IF FOUND THEN
    NEW.organization_id := profile_org;
  END IF;
  NEW.updated := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_stamp_profile_private ON public.profile_private;
CREATE TRIGGER trg_stamp_profile_private
  BEFORE INSERT OR UPDATE ON public.profile_private
  FOR EACH ROW EXECUTE FUNCTION public.stamp_profile_private();

DROP TRIGGER IF EXISTS trg_audit_profile_private ON public.profile_private;
CREATE TRIGGER trg_audit_profile_private
  AFTER INSERT OR UPDATE OR DELETE ON public.profile_private
  FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row();

-- Moves values written to the old columns. Empty values are ignored: an app version that is
-- still open somewhere reads the old columns as empty and would otherwise erase the real ones.
-- The name sorts last, so the checks in trg_protect_profile_fields run first.
CREATE OR REPLACE FUNCTION public.move_private_profile_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF nullif(NEW.salary, 0) IS NOT NULL OR nullif(btrim(NEW.mobile), '') IS NOT NULL
     OR nullif(btrim(NEW.emergency_contact), '') IS NOT NULL OR nullif(btrim(NEW.location), '') IS NOT NULL THEN
    INSERT INTO profile_private AS p (id, organization_id, salary, mobile, emergency_contact, location)
    VALUES (NEW.id, NEW.organization_id, nullif(NEW.salary, 0), nullif(btrim(NEW.mobile), ''),
            nullif(btrim(NEW.emergency_contact), ''), nullif(btrim(NEW.location), ''))
    ON CONFLICT (id) DO UPDATE SET
      salary = coalesce(excluded.salary, p.salary),
      mobile = coalesce(excluded.mobile, p.mobile),
      emergency_contact = coalesce(excluded.emergency_contact, p.emergency_contact),
      location = coalesce(excluded.location, p.location);
  END IF;
  NEW.salary := NULL;
  NEW.mobile := NULL;
  NEW.emergency_contact := NULL;
  NEW.location := NULL;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_zz_move_private_profile_fields ON public.profiles;
CREATE TRIGGER trg_zz_move_private_profile_fields
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.move_private_profile_fields();

CREATE OR REPLACE FUNCTION public.sync_profile_private_org()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE profile_private SET organization_id = NEW.organization_id WHERE id = NEW.id;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS trg_sync_profile_private_org ON public.profiles;
CREATE TRIGGER trg_sync_profile_private_org
  AFTER UPDATE OF organization_id ON public.profiles
  FOR EACH ROW WHEN (NEW.organization_id IS DISTINCT FROM OLD.organization_id)
  EXECUTE FUNCTION public.sync_profile_private_org();

-- Move the existing values: the trigger above does the work.
UPDATE public.profiles SET mobile = mobile
WHERE salary IS NOT NULL OR mobile IS NOT NULL OR emergency_contact IS NOT NULL OR location IS NOT NULL;

-- ── notifications ───────────────────────────────────────────────────────────────────────────
ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS created_by uuid;
COMMENT ON COLUMN public.notifications.created_by IS
  'The signed-in user who wrote this row. Null when the system wrote it.';

-- Stamps the sender. Anyone below HR can write one kind only (managers also announcements): "<own name> checked in late" to their
-- own manager, and only when today's record says so. Repeats within 12 hours are dropped.
CREATE OR REPLACE FUNCTION public.stamp_notification()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE caller profiles%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  NEW.created_by := auth.uid();
  NEW.created := now();
  SELECT * INTO caller FROM profiles WHERE id = auth.uid();
  IF caller.role NOT IN ('SUPER_ADMIN', 'ADMIN', 'HR')
     AND NOT (caller.role = 'MANAGER' AND NEW.type = 'ANNOUNCEMENT') THEN
    IF NEW.type <> 'ATTENDANCE' OR NEW.user_id IS DISTINCT FROM caller.line_manager_id
       OR NOT EXISTS (
         SELECT 1 FROM attendance a
         WHERE a.employee_id = caller.id::text AND a.status = 'LATE'
           AND a.date >= (now() AT TIME ZONE 'UTC')::date - 1
       ) THEN
      RAISE EXCEPTION 'You cannot send this notification';
    END IF;
    NEW.title := caller.name || ' checked in late';
    IF coalesce(NEW.message, '') !~ '^Checked in at [0-9T:.Z+ -]{1,40} on \d{4}-\d{2}-\d{2}$' THEN
      NEW.message := NULL;
    END IF;
    NEW.priority := 'NORMAL';
    NEW.reference_id := NULL;
    NEW.reference_type := 'attendance';
    NEW.action_url := NULL;
    NEW.metadata := NULL;
    IF EXISTS (
      SELECT 1 FROM notifications n
      WHERE n.created_by = caller.id AND n.type = 'ATTENDANCE' AND n.created > now() - interval '12 hours'
    ) THEN
      RETURN NULL;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_stamp_notification ON public.notifications;
CREATE TRIGGER trg_stamp_notification
  BEFORE INSERT ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION public.stamp_notification();

DROP POLICY IF EXISTS "notifications_insert" ON public.notifications;
CREATE POLICY "notifications_insert" ON public.notifications FOR INSERT WITH CHECK (
  public.is_super_admin()
  OR (organization_id = public.auth_org_id()
      AND public.storage_profile_org(user_id::text) = public.auth_org_id()
      AND (public.auth_role() IN ('ADMIN', 'HR')
           OR (public.auth_role() = 'MANAGER' AND type = 'ANNOUNCEMENT')
           OR type = 'ATTENDANCE'))
);

-- ADMIN/HR see and delete the notices of their own people, not those of the platform team.
DROP POLICY IF EXISTS "notifications_select" ON public.notifications;
CREATE POLICY "notifications_select" ON public.notifications FOR SELECT USING (
  public.is_super_admin()
  OR user_id = auth.uid()
  OR (organization_id = public.auth_org_id() AND public.auth_role() IN ('ADMIN', 'HR')
      AND public.storage_profile_org(user_id::text) = public.auth_org_id())
);
DROP POLICY IF EXISTS "notifications_delete" ON public.notifications;
CREATE POLICY "notifications_delete" ON public.notifications FOR DELETE USING (
  public.is_super_admin()
  OR user_id = auth.uid()
  OR (organization_id = public.auth_org_id() AND public.auth_role() IN ('ADMIN', 'HR')
      AND public.storage_profile_org(user_id::text) = public.auth_org_id())
);

-- ── upgrade requests ────────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "upgrade_requests_select" ON public.upgrade_requests;
CREATE POLICY "upgrade_requests_select" ON public.upgrade_requests FOR SELECT USING (
  public.is_super_admin()
  OR (organization_id = public.auth_org_id() AND public.auth_role() IN ('ADMIN', 'HR'))
);
DROP POLICY IF EXISTS "upgrade_requests_insert" ON public.upgrade_requests;
CREATE POLICY "upgrade_requests_insert" ON public.upgrade_requests FOR INSERT WITH CHECK (
  public.is_super_admin()
  OR (organization_id = public.auth_org_id() AND public.auth_role() IN ('ADMIN', 'HR')
      AND status = 'PENDING'
      AND processed_by IS NULL AND processed_at IS NULL AND admin_notes IS NULL
      AND (donation_screenshot IS NULL
           OR split_part(donation_screenshot, '/', 1) = public.auth_org_id()::text))
);

-- ── announcements ───────────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "announcements_select" ON public.announcements;
CREATE POLICY "announcements_select" ON public.announcements FOR SELECT USING (
  public.is_super_admin()
  OR (organization_id = public.auth_org_id() AND (
        public.auth_role() IN ('ADMIN', 'HR')
        OR author_id = auth.uid()
        OR coalesce(cardinality(target_roles), 0) = 0
        OR public.auth_role() = ANY (target_roles)))
);
DROP POLICY IF EXISTS "announcements_update" ON public.announcements;
CREATE POLICY "announcements_update" ON public.announcements FOR UPDATE USING (
  public.is_super_admin()
  OR (organization_id = public.auth_org_id() AND (
        public.auth_role() IN ('ADMIN', 'HR')
        OR (public.auth_role() = 'MANAGER' AND author_id = auth.uid())))
);

-- The author is always the person who wrote it, and an edit never changes it.
CREATE OR REPLACE FUNCTION public.stamp_announcement_author()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.author_id := auth.uid();
    NEW.author_name := coalesce((SELECT name FROM profiles WHERE id = auth.uid()), NEW.author_name);
  ELSE
    -- Deleting a profile sets author_id to null through the foreign key; let that through.
    IF NEW.author_id IS NOT NULL THEN
      NEW.author_id := OLD.author_id;
    END IF;
    NEW.author_name := OLD.author_name;
    NEW.organization_id := OLD.organization_id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_stamp_announcement_author ON public.announcements;
CREATE TRIGGER trg_stamp_announcement_author
  BEFORE INSERT OR UPDATE ON public.announcements
  FOR EACH ROW EXECUTE FUNCTION public.stamp_announcement_author();

-- ── showcase ────────────────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "showcase_orgs_select" ON public.showcase_organizations;
CREATE POLICY "showcase_orgs_select" ON public.showcase_organizations FOR SELECT USING (
  is_active = true OR public.is_super_admin()
);

-- Same as 0024, plus: only this trigger and Super Admins write the consent record.
CREATE OR REPLACE FUNCTION public.enforce_showcase_consent()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_super_admin() THEN
    NEW.landing_consent_at := OLD.landing_consent_at;
    NEW.landing_consent_note := OLD.landing_consent_note;
  END IF;

  IF NEW.show_on_landing IS DISTINCT FROM OLD.show_on_landing THEN
    -- A demo organization is not a customer and must never be showcased.
    IF coalesce(NEW.is_demo, false) THEN
      RAISE EXCEPTION 'A demo organization cannot be shown in the showcase';
    END IF;

    -- Super admins (no organization_id of their own) may always record consent obtained
    -- out of band. Otherwise the caller must be an ADMIN of this organization.
    IF NOT EXISTS (
      SELECT 1 FROM profiles p
       WHERE p.id = auth.uid()
         AND (p.role = 'SUPER_ADMIN' OR (p.role = 'ADMIN' AND p.organization_id = NEW.id))
    ) THEN
      RAISE EXCEPTION 'Only an ADMIN of this organization may change showcase consent';
    END IF;

    -- Stamp the grant. Withdrawal leaves the previous timestamp in place.
    IF NEW.show_on_landing THEN
      NEW.landing_consent_at := now();
      IF NOT public.is_super_admin() THEN
        NEW.landing_consent_note := NULL;
      END IF;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- ── storage ─────────────────────────────────────────────────────────────────────────────────
-- Logos stay public through their URL, because the bucket is public. This policy only decides
-- who can list them.
DROP POLICY IF EXISTS "org_logos_select" ON storage.objects;
CREATE POLICY "org_logos_select" ON storage.objects FOR SELECT USING (
  bucket_id = 'org-logos' AND (
    public.is_super_admin() OR (storage.foldername(name))[1] = public.auth_org_id()::text
  )
);

DROP POLICY IF EXISTS "donation_screenshots_select" ON storage.objects;
CREATE POLICY "donation_screenshots_select" ON storage.objects FOR SELECT USING (
  bucket_id = 'donation-screenshots' AND (
    public.is_super_admin()
    OR (public.auth_role() IN ('ADMIN', 'HR') AND (storage.foldername(name))[1] = public.auth_org_id()::text)
  )
);

-- One avatar per person: avatars/<profile id>/avatar.webp, and only for organization members.
DROP POLICY IF EXISTS "avatars_insert" ON storage.objects;
CREATE POLICY "avatars_insert" ON storage.objects FOR INSERT WITH CHECK (
  bucket_id = 'avatars' AND name = (storage.foldername(name))[1] || '/avatar.webp' AND (
    public.is_super_admin()
    OR (public.storage_profile_org((storage.foldername(name))[1]) = public.auth_org_id()
        AND ((storage.foldername(name))[1] = auth.uid()::text OR public.auth_role() IN ('ADMIN', 'HR')))
  )
);
DROP POLICY IF EXISTS "avatars_update" ON storage.objects;
CREATE POLICY "avatars_update" ON storage.objects FOR UPDATE USING (
  bucket_id = 'avatars' AND name = (storage.foldername(name))[1] || '/avatar.webp' AND (
    public.is_super_admin()
    OR (public.storage_profile_org((storage.foldername(name))[1]) = public.auth_org_id()
        AND ((storage.foldername(name))[1] = auth.uid()::text OR public.auth_role() IN ('ADMIN', 'HR')))
  )
);

-- One photo per attendance record: selfies/<attendance id>/selfie.webp.
DROP POLICY IF EXISTS "selfies_insert" ON storage.objects;
CREATE POLICY "selfies_insert" ON storage.objects FOR INSERT WITH CHECK (
  bucket_id = 'selfies' AND name = (storage.foldername(name))[1] || '/selfie.webp' AND EXISTS (
    SELECT 1 FROM public.storage_attendance_owner((storage.foldername(name))[1]) o
    WHERE o.employee_id = auth.uid()::text AND o.organization_id = public.auth_org_id()
  )
);

-- ── check-in photo cleanup ──────────────────────────────────────────────────────────────────
-- The old job 'selfie-cleanup' cleared the path before the photo was deleted. The Edge Function
-- cron-selfie-storage-cleanup does both, so it becomes the only job. Its address and secret are
-- copied from the trial job, which calls a function on the same server. A problem here only gives
-- a warning, so that it cannot undo the rules above.
DO $$
DECLARE template text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM cron.job WHERE command LIKE '%cron-selfie-storage-cleanup%') THEN
    SELECT command INTO template FROM cron.job WHERE command LIKE '%/cron-expire-trials%' LIMIT 1;
    IF template IS NULL THEN
      RAISE WARNING 'Photo cleanup NOT changed: no job calls cron-expire-trials, so its address could not be copied';
      RETURN;
    END IF;
    PERFORM cron.schedule('selfie-storage-cleanup', '30 2 * * *',
      replace(template, 'cron-expire-trials', 'cron-selfie-storage-cleanup'));
  END IF;

  PERFORM cron.unschedule(jobname) FROM cron.job WHERE jobname = 'selfie-cleanup';

  -- Photos whose path was already cleared: link them again, so that the job deletes them.
  UPDATE attendance a SET selfie = o.name
  FROM storage.objects o
  WHERE o.bucket_id = 'selfies' AND o.name = a.id::text || '/selfie.webp'
    AND a.selfie IS NULL AND a.date < current_date - 30;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Photo cleanup NOT changed: %', SQLERRM;
END;
$$;

COMMIT;

NOTIFY pgrst, 'reload schema';

-- Shows the result. Expect: 0062 is live, selfie-storage-cleanup.
SELECT '0062 is live' AS result,
       (SELECT string_agg(jobname, ', ') FROM cron.job WHERE jobname LIKE '%selfie%' AND active) AS photo_job;
