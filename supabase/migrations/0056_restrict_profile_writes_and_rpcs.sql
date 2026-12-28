-- Migration 0056: close direct profile writes and restrict internal database functions
--
-- 1. Profiles are created and deleted by Edge Functions (service role), never by a browser, so
--    the insert and delete policies now allow SUPER_ADMIN only.
-- 2. The profile trigger from 0047 covered UPDATE only and did not protect the primary key. It
--    now also runs before INSERT, and refuses any change of id.
-- 3. PostgreSQL lets everyone execute a new function by default. Maintenance and rate-limit
--    functions are now service-role only, and notify_super_admins needs an ADMIN or HR caller.
--
-- Edge functions (service role), pg_cron and the SQL Editor have no auth.uid() and are not
-- restricted by the trigger. Deploy the Edge Functions of the same release together with this.
--
-- Safe to run more than once. Apply by hand in the Supabase SQL Editor (same as 0040-0055).

BEGIN;

-- ── profiles: policies ──────────────────────────────────────────────────────────────────────
DROP POLICY IF EXISTS "profiles_insert" ON public.profiles;
CREATE POLICY "profiles_insert" ON public.profiles FOR INSERT WITH CHECK (
  public.is_super_admin()
);

DROP POLICY IF EXISTS "profiles_delete" ON public.profiles;
CREATE POLICY "profiles_delete" ON public.profiles FOR DELETE USING (
  public.is_super_admin()
);

-- ── profiles: trigger ───────────────────────────────────────────────────────────────────────
-- Same rules as 0047, plus the INSERT branch and the id check at the top.
CREATE OR REPLACE FUNCTION public.protect_profile_fields()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller profiles%ROWTYPE;
  col text;
  -- Fields that only ADMIN/HR (or the platform) may change. Compared as JSON, so a column
  -- missing from this database simply compares null = null.
  privileged text[] := ARRAY[
    'role', 'organization_id', 'email', 'employee_id', 'designation', 'department',
    'line_manager_id', 'team_id', 'shift_id', 'employment_type', 'work_type',
    'joining_date', 'salary', 'status'
  ];
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;

  -- The id ties a login to its role, so nobody may move a profile to another login.
  IF TG_OP = 'UPDATE' AND NEW.id IS DISTINCT FROM OLD.id THEN
    RAISE EXCEPTION 'A profile id cannot be changed';
  END IF;

  IF public.is_super_admin() THEN
    RETURN NEW;
  END IF;

  -- Second barrier behind the insert policy, in case a policy is loosened later.
  IF TG_OP = 'INSERT' THEN
    RAISE EXCEPTION 'Only a Super Admin can insert a profile directly';
  END IF;

  SELECT * INTO caller FROM profiles WHERE id = auth.uid();

  IF OLD.role = 'SUPER_ADMIN' OR NEW.role = 'SUPER_ADMIN' THEN
    RAISE EXCEPTION 'Only a Super Admin can change a Super Admin account';
  END IF;
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id THEN
    RAISE EXCEPTION 'A profile cannot be moved to another organization';
  END IF;

  IF caller.role IN ('ADMIN', 'HR') AND caller.organization_id = OLD.organization_id THEN
    IF NEW.role IS DISTINCT FROM OLD.role THEN
      IF OLD.id = auth.uid() THEN
        RAISE EXCEPTION 'You cannot change your own role';
      END IF;
      IF (NEW.role = 'ADMIN' OR OLD.role = 'ADMIN') AND caller.role <> 'ADMIN' THEN
        RAISE EXCEPTION 'Only an ADMIN can grant or remove the ADMIN role';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- Everyone else may edit only their own profile, and only its personal fields.
  IF OLD.id <> auth.uid() THEN
    RAISE EXCEPTION 'You can only edit your own profile';
  END IF;
  FOREACH col IN ARRAY privileged LOOP
    IF to_jsonb(NEW) -> col IS DISTINCT FROM to_jsonb(OLD) -> col THEN
      RAISE EXCEPTION 'Only ADMIN or HR can change %', col;
    END IF;
  END LOOP;
  -- Self-verification is allowed only once the sign-in email is actually confirmed.
  IF NEW.verified IS DISTINCT FROM OLD.verified AND NOT (
    NEW.verified IS TRUE
    AND EXISTS (SELECT 1 FROM auth.users u WHERE u.id = auth.uid() AND u.email_confirmed_at IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'Only ADMIN or HR can change verification';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_profile_fields ON public.profiles;
CREATE TRIGGER trg_protect_profile_fields
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_profile_fields();

-- ── audit log retention ─────────────────────────────────────────────────────────────────────
-- Keeps at least 12 months, so that no caller can empty the audit trail through this function.
CREATE OR REPLACE FUNCTION public.prune_audit_logs(p_keep_months int DEFAULT 24)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_deleted bigint;
BEGIN
  IF p_keep_months IS NULL OR p_keep_months < 12 THEN
    RAISE EXCEPTION 'Audit logs must be kept for at least 12 months';
  END IF;
  DELETE FROM public.audit_logs
  WHERE occurred_at < now() - make_interval(months => p_keep_months);
  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

-- ── notify_super_admins: ADMIN or HR only ───────────────────────────────────────────────────
-- Same body as 0015 plus the role check. Its only caller is the Upgrade page (ADMIN and HR).
CREATE OR REPLACE FUNCTION public.notify_super_admins(
  p_type text,
  p_title text,
  p_message text DEFAULT NULL,
  p_priority text DEFAULT 'NORMAL',
  p_reference_type text DEFAULT NULL,
  p_reference_id uuid DEFAULT NULL,
  p_action_url text DEFAULT NULL
)
RETURNS SETOF uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  sa record;
  new_id uuid;
BEGIN
  IF public.auth_role() NOT IN ('ADMIN', 'HR', 'SUPER_ADMIN') THEN
    RAISE EXCEPTION 'Only ADMIN or HR can notify the platform team';
  END IF;

  FOR sa IN
    SELECT id FROM public.profiles WHERE role = 'SUPER_ADMIN'
  LOOP
    INSERT INTO public.notifications (
      user_id, type, title, message, is_read, priority,
      reference_type, reference_id, action_url
    ) VALUES (
      sa.id, p_type, p_title, p_message, false, p_priority,
      p_reference_type, p_reference_id, p_action_url
    ) RETURNING id INTO new_id;

    RETURN NEXT new_id;
  END LOOP;

  RETURN;
END
$$;

-- ── who may execute what ────────────────────────────────────────────────────────────────────
-- Supabase also grants to anon and authenticated by name, so revoking from PUBLIC is not enough.
REVOKE ALL ON FUNCTION public.prune_audit_logs(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_audit_logs(int) TO service_role;

REVOKE ALL ON FUNCTION public.prune_registration_attempts() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_registration_attempts() TO service_role;

REVOKE ALL ON FUNCTION public.check_registration_rate_limit(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_registration_rate_limit(text, text) TO service_role;

REVOKE ALL ON FUNCTION public.notify_super_admins(text, text, text, text, text, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.notify_super_admins(text, text, text, text, text, uuid, text) TO authenticated;

COMMIT;
