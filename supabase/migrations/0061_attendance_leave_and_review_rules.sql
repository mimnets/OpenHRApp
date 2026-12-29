-- Migration 0061: the database fills in what employees should not choose
--
-- attendance   Employees: the date must match the check-in, only PRESENT or LATE, and LATE is
--              worked out again from the shift. Remarks can be added to, not replaced. A selfie
--              link can only point to the record's own photo. Managers may correct times, status
--              and remarks of the people they manage, and nothing else.
-- leaves       Name, first status and the minimum day count come from the database. Nobody becomes
--              the sole approver of their own leave by changing an HR or Admin account, or their
--              own manager, in the last 7 days.
-- reviews      The attendance and leave summary is calculated here. HR and Admins do not rate or
--              finalize their own review while another one can. Reviews are in the audit log.
-- profiles     Manager, team and shift must belong to the same organization.
--
-- Edge functions, crons (service role) and the SQL Editor have no auth.uid() and are not
-- restricted, except by the profiles rule. Replaces the trigger functions of 0050 and 0053 in full.
-- Safe to run more than once. Apply by hand in the Supabase SQL Editor (same as 0040-0060).

BEGIN;

-- ── helpers ─────────────────────────────────────────────────────────────────────────────────
-- An organization's setting as JSON, or NULL when it is missing or not valid JSON.
CREATE OR REPLACE FUNCTION public.org_setting(org uuid, setting_key text)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  RETURN (SELECT value::jsonb FROM settings WHERE organization_id = org AND key = setting_key);
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- The id of a member of the organization in its standard form, or NULL.
CREATE OR REPLACE FUNCTION public.member_id(org uuid, id_text text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT id::text FROM profiles
  WHERE organization_id = org AND id::text = lower(btrim(id_text, E' \t\r\n'))
$$;

-- The shift that applies to an employee: their own, otherwise the default one.
CREATE OR REPLACE FUNCTION public.employee_shift(org uuid, own_shift uuid)
RETURNS shifts
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT s.* FROM shifts s
  WHERE s.organization_id = org AND (s.id = own_shift OR s.is_default)
  ORDER BY (s.id = own_shift) DESC NULLS LAST
  LIMIT 1
$$;

-- Working days without holidays, as on the leave form. NULL when the settings are not usable.
CREATE OR REPLACE FUNCTION public.leave_working_days(org uuid, own_shift uuid, first_day date, last_day date)
RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  days text[] := (public.employee_shift(org, own_shift)).working_days;
  holidays jsonb := public.org_setting(org, 'holidays');
BEGIN
  IF COALESCE(cardinality(days), 0) = 0 THEN
    days := ARRAY(SELECT jsonb_array_elements_text(public.org_setting(org, 'app_config') -> 'workingDays'));
  END IF;
  IF COALESCE(cardinality(days), 0) = 0 THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(holidays) IS DISTINCT FROM 'array' THEN
    holidays := '[]';
  END IF;
  RETURN (
    SELECT count(*) FROM generate_series(first_day::timestamp, last_day::timestamp, interval '1 day') d
    WHERE to_char(d, 'DY') IN (SELECT upper(left(x, 3)) FROM unnest(days) x)
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(holidays) h WHERE h ->> 'date' = to_char(d, 'YYYY-MM-DD'))
  );
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- LATE when the check-in is after the start of the shift plus the grace period. NULL when it cannot
-- be decided. UTC is the value of organizations that never chose a time zone, so it does not count.
CREATE OR REPLACE FUNCTION public.check_in_status(org uuid, own_shift uuid, check_in timestamptz)
RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  cfg jsonb := public.org_setting(org, 'app_config');
  shift shifts := public.employee_shift(org, own_shift);
  zone text := cfg ->> 'timezone';
  starts time := COALESCE(shift.start_time, (cfg ->> 'officeStartTime')::time);
  grace integer := COALESCE(shift.late_grace_period, (cfg ->> 'lateGracePeriod')::integer, 0);
  local_time time;
BEGIN
  IF zone IS NULL OR zone IN ('', 'UTC') OR starts IS NULL OR check_in IS NULL THEN
    RETURN NULL;
  END IF;
  local_time := date_trunc('minute', check_in AT TIME ZONE zone)::time;
  RETURN CASE WHEN extract(epoch FROM local_time) > extract(epoch FROM starts) + grace * 60
              THEN 'LATE' ELSE 'PRESENT' END;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- Whether another HR or Admin can decide. Someone who was deactivated, demoted or deleted in the
-- last 7 days still counts, so that nobody can clear the way for their own request.
CREATE OR REPLACE FUNCTION public.has_other_leave_approver(org uuid, me uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE organization_id = org
      AND id <> me
      AND role IN ('ADMIN', 'HR')
      AND COALESCE(status, 'ACTIVE') <> 'INACTIVE'
  ) OR EXISTS (
    SELECT 1 FROM audit_logs a
    LEFT JOIN profiles p ON p.id::text = a.record_id
    WHERE a.organization_id = org
      AND a.table_name = 'profiles'
      AND a.record_id <> me::text
      AND a.occurred_at > now() - interval '7 days'
      AND (
        (a.action = 'UPDATE' AND a.old_data ->> 'role' IN ('ADMIN', 'HR') AND a.new_data ->> 'role' NOT IN ('ADMIN', 'HR'))
        OR (a.action = 'UPDATE' AND a.new_data ->> 'status' = 'INACTIVE' AND p.role IN ('ADMIN', 'HR'))
        OR (a.action = 'DELETE' AND a.old_data ->> 'role' IN ('ADMIN', 'HR')
            AND COALESCE(a.old_data ->> 'status', 'ACTIVE') <> 'INACTIVE')
      )
  )
$$;

-- Whether this person removed or replaced their own manager in the last 7 days.
CREATE OR REPLACE FUNCTION public.changed_own_manager(me uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM audit_logs
    WHERE table_name = 'profiles' AND record_id = me::text AND actor_id = me AND action = 'UPDATE'
      AND occurred_at > now() - interval '7 days'
      AND old_data ->> 'line_manager_id' IS NOT NULL
      AND old_data ->> 'line_manager_id' <> me::text
  )
$$;

REVOKE ALL ON FUNCTION public.org_setting(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.member_id(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.employee_shift(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.leave_working_days(uuid, uuid, date, date) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.check_in_status(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.has_other_leave_approver(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.changed_own_manager(uuid) FROM PUBLIC, anon, authenticated;

-- ── leaves ──────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.protect_leave_workflow()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller profiles%ROWTYPE;
  me text := auth.uid()::text;
  fixed text[] := ARRAY['status', 'manager_remarks', 'updated'];
  workflows jsonb;
  boss text;
  is_own boolean;
  waiting_for_boss boolean;
BEGIN
  IF auth.uid() IS NULL OR public.is_super_admin() THEN
    RETURN NEW;
  END IF;
  SELECT * INTO caller FROM profiles WHERE id = auth.uid();

  IF TG_OP = 'INSERT' OR NEW.employee_id IS DISTINCT FROM OLD.employee_id THEN
    NEW.employee_id := public.member_id(NEW.organization_id, NEW.employee_id);
    IF NEW.employee_id IS NULL THEN
      RAISE EXCEPTION 'The employee does not belong to this organization';
    END IF;
    NEW.employee_name := (SELECT name FROM profiles WHERE id::text = NEW.employee_id);
  END IF;

  IF caller.role IN ('ADMIN', 'HR') AND caller.organization_id = NEW.organization_id THEN
    is_own := NEW.employee_id = me;
    IF TG_OP = 'UPDATE' THEN
      is_own := is_own OR lower(btrim(OLD.employee_id, E' \t\r\n')) = me;
      waiting_for_boss := OLD.status = 'PENDING_MANAGER' AND OLD.line_manager_id IS NOT NULL AND OLD.line_manager_id <> me;
    ELSE
      waiting_for_boss := caller.line_manager_id IS NOT NULL AND caller.line_manager_id <> caller.id;
    END IF;

    IF NOT is_own OR (NOT waiting_for_boss AND NOT public.changed_own_manager(caller.id)
                      AND NOT public.has_other_leave_approver(caller.organization_id, caller.id)) THEN
      RETURN NEW;
    END IF;
    IF TG_OP = 'UPDATE' THEN
      RAISE EXCEPTION 'Another HR or Admin must act on your own leave request';
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.employee_id IS DISTINCT FROM me THEN
      RAISE EXCEPTION 'You can only apply for your own leave';
    END IF;
    IF NEW.status NOT IN ('PENDING_MANAGER', 'PENDING_HR') THEN
      RAISE EXCEPTION 'A new leave request must be pending';
    END IF;
    IF NEW.end_date < NEW.start_date OR NEW.end_date - NEW.start_date > 366 OR COALESCE(NEW.total_days, 0) <= 0 THEN
      RAISE EXCEPTION 'The leave dates or the number of days are not valid';
    END IF;
    -- Never fewer days than the form counts, and never more than the calendar has.
    NEW.total_days := LEAST(
      NEW.end_date - NEW.start_date + 1,
      GREATEST(NEW.total_days, public.leave_working_days(caller.organization_id, caller.shift_id, NEW.start_date, NEW.end_date))
    );

    -- The manager goes first, unless the department sends requests straight to HR. The same rule
    -- as in src/services/leave.service.ts.
    boss := (SELECT id::text FROM profiles
             WHERE id = caller.line_manager_id AND id <> caller.id AND organization_id = caller.organization_id);
    workflows := public.org_setting(caller.organization_id, 'workflows');
    NEW.status := CASE
      WHEN boss IS NULL THEN 'PENDING_HR'
      WHEN jsonb_typeof(workflows) = 'array' AND (
        SELECT w ->> 'approverRole' FROM jsonb_array_elements(workflows) WITH ORDINALITY AS t(w, n)
        WHERE w ->> 'department' = COALESCE(NULLIF(caller.department, ''), 'Unassigned')
        ORDER BY n LIMIT 1
      ) IN ('HR', 'ADMIN') THEN 'PENDING_HR'
      ELSE 'PENDING_MANAGER'
    END;
    NEW.line_manager_id := boss;
    -- NULL until a manager acts. The app shows "Manager Approved" only when this is set.
    NEW.manager_remarks := NULL;
    NEW.approver_remarks := NULL;
    NEW.applied_date := now()::date;
    NEW.created := now();
    RETURN NEW;
  END IF;

  -- The assigned line manager acts once, on a request waiting for them, changing only the
  -- status and their remarks.
  IF OLD.line_manager_id = me AND OLD.employee_id <> me
     AND OLD.status = 'PENDING_MANAGER' AND NEW.status IN ('PENDING_HR', 'REJECTED')
     AND (to_jsonb(NEW) - fixed) = (to_jsonb(OLD) - fixed) THEN
    NEW.manager_remarks := COALESCE(NEW.manager_remarks, '');
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Only the assigned manager, HR or an Admin can act on this leave request';
END;
$$;

CREATE OR REPLACE FUNCTION public.protect_own_leave_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  me text := auth.uid()::text;
BEGIN
  IF auth.uid() IS NULL OR public.is_super_admin() OR lower(btrim(OLD.employee_id, E' \t\r\n')) <> me THEN
    RETURN OLD;
  END IF;
  IF (OLD.status <> 'PENDING_MANAGER' OR OLD.line_manager_id IS NULL OR OLD.line_manager_id = me)
     AND NOT public.has_other_leave_approver(OLD.organization_id, auth.uid()) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Another HR or Admin must act on your own leave request';
END;
$$;

-- ── attendance ──────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.protect_attendance_workflow()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller profiles%ROWTYPE;
  me text := auth.uid()::text;
  -- Check-in times are built from the device clock rounded to the minute.
  slack interval := interval '15 minutes';
  fixed text[] := ARRAY['check_out', 'remarks', 'selfie', 'updated'];
  manager_fields text[] := ARRAY['check_in', 'check_out', 'status', 'remarks', 'updated'];
  is_staff boolean;
BEGIN
  IF auth.uid() IS NULL OR public.is_super_admin() THEN
    RETURN NEW;
  END IF;
  SELECT * INTO caller FROM profiles WHERE id = auth.uid();
  is_staff := caller.role IN ('ADMIN', 'HR') AND caller.organization_id = NEW.organization_id;

  IF TG_OP = 'INSERT' OR NEW.employee_id IS DISTINCT FROM OLD.employee_id THEN
    NEW.employee_id := public.member_id(NEW.organization_id, NEW.employee_id);
    IF NEW.employee_id IS NULL THEN
      RAISE EXCEPTION 'The employee does not belong to this organization';
    END IF;
    NEW.employee_name := (SELECT name FROM profiles WHERE id::text = NEW.employee_id);
  END IF;

  -- The app uploads the photo after the check-in, to a folder named after the record.
  IF NEW.selfie IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.selfie IS DISTINCT FROM OLD.selfie)
     AND (TG_OP = 'INSERT' OR NEW.selfie <> NEW.id::text || '/selfie.webp') THEN
    RAISE EXCEPTION 'A selfie must be the photo of this attendance record';
  END IF;

  IF is_staff THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.employee_id IS DISTINCT FROM me THEN
      RAISE EXCEPTION 'You can only check in for yourself';
    END IF;
    IF NEW.check_in IS NULL OR NEW.check_in > now() + slack OR NEW.check_in < now() - interval '7 days'
       OR NEW.check_out IS NOT NULL THEN
      RAISE EXCEPTION 'Attendance time is out of range';
    END IF;
    -- One day of difference, because the app takes the date from UTC and the time from the device.
    IF abs(NEW.date - (NEW.check_in AT TIME ZONE 'UTC')::date) > 1 THEN
      RAISE EXCEPTION 'The attendance date does not match the check-in time';
    END IF;
    IF COALESCE(NEW.status, 'PRESENT') NOT IN ('PRESENT', 'LATE') THEN
      RAISE EXCEPTION 'A check-in is either PRESENT or LATE';
    END IF;
    -- As in the app, factory duty is never late. A LATE from the app is kept.
    IF NEW.duty_type IS DISTINCT FROM 'FACTORY'
       AND public.check_in_status(caller.organization_id, caller.shift_id, NEW.check_in) = 'LATE' THEN
      NEW.status := 'LATE';
    END IF;
    NEW.created := now();
    RETURN NEW;
  END IF;

  IF caller.role = 'MANAGER' AND OLD.employee_id <> me AND public.manages_employee(OLD.employee_id)
     AND (to_jsonb(NEW) - manager_fields) = (to_jsonb(OLD) - manager_fields) THEN
    RETURN NEW;
  END IF;

  IF OLD.employee_id IS DISTINCT FROM me THEN
    RAISE EXCEPTION 'You can only update your own attendance';
  END IF;
  IF (to_jsonb(NEW) - fixed) <> (to_jsonb(OLD) - fixed) THEN
    RAISE EXCEPTION 'Only check-out, remarks and the selfie can be changed';
  END IF;
  -- No "after check-in" rule: night-shift check-outs are stored against the check-in date.
  IF NEW.check_out IS DISTINCT FROM OLD.check_out
     AND (OLD.check_out IS NOT NULL OR NEW.check_out IS NULL OR NEW.check_out > now() + slack) THEN
    RAISE EXCEPTION 'Check-out can be set once and not in the future';
  END IF;
  IF NEW.selfie IS DISTINCT FROM OLD.selfie AND OLD.selfie IS NOT NULL THEN
    RAISE EXCEPTION 'The check-in selfie cannot be replaced';
  END IF;
  -- Earlier remarks stay. If HR wrote something after the app loaded the record, both are kept.
  IF COALESCE(OLD.remarks, '') <> '' AND left(COALESCE(NEW.remarks, ''), length(OLD.remarks)) <> OLD.remarks THEN
    NEW.remarks := concat_ws(' | ', OLD.remarks, NULLIF(btrim(NEW.remarks), ''));
  END IF;
  RETURN NEW;
END;
$$;

-- ── performance_reviews ─────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.protect_review_workflow()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  caller profiles%ROWTYPE;
  cycle review_cycles%ROWTYPE;
  me text := auth.uid()::text;
  self_fields text[] := ARRAY['status', 'submitted_at', 'self_ratings', 'updated'];
  manager_fields text[] := ARRAY['status', 'manager_reviewed_at', 'manager_ratings', 'updated'];
  is_own boolean;
  waiting_for_boss boolean;
  recorded integer;
  by_type jsonb;
BEGIN
  IF auth.uid() IS NULL OR public.is_super_admin() THEN
    RETURN NEW;
  END IF;
  SELECT * INTO caller FROM profiles WHERE id = auth.uid();

  IF TG_OP = 'INSERT' OR NEW.employee_id IS DISTINCT FROM OLD.employee_id THEN
    NEW.employee_id := public.member_id(NEW.organization_id, NEW.employee_id);
    IF NEW.employee_id IS NULL THEN
      RAISE EXCEPTION 'The employee does not belong to this organization';
    END IF;
    NEW.employee_name := (SELECT name FROM profiles WHERE id::text = NEW.employee_id);
  END IF;

  IF TG_OP = 'INSERT' THEN
    SELECT * INTO cycle FROM review_cycles WHERE id = NEW.cycle_id AND organization_id = NEW.organization_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The review cycle does not belong to this organization';
    END IF;

    -- The summary, counted as in src/services/review.service.ts: one status per day.
    SELECT count(*),
           count(*) FILTER (WHERE status IN ('PRESENT', 'LATE')),
           count(*) FILTER (WHERE status = 'LATE'),
           count(*) FILTER (WHERE status = 'ABSENT')
      INTO recorded, NEW.present_days, NEW.late_days, NEW.absent_days
      FROM (SELECT DISTINCT ON (date) COALESCE(status, 'PRESENT') AS status FROM attendance
            WHERE organization_id = NEW.organization_id AND employee_id = NEW.employee_id
              AND date BETWEEN cycle.start_date AND cycle.end_date
            ORDER BY date, created) days;
    NEW.early_out_days := 0;
    NEW.attendance_percentage := COALESCE(round(100.0 * NEW.present_days / NULLIF(recorded, 0)), 0);
    SELECT COALESCE(jsonb_object_agg(type, days), '{}') INTO by_type
      FROM (SELECT upper(type) AS type, sum(COALESCE(total_days, 0)) AS days FROM leaves
            WHERE organization_id = NEW.organization_id AND employee_id = NEW.employee_id
              AND status = 'APPROVED' AND start_date >= cycle.start_date AND end_date <= cycle.end_date
            GROUP BY upper(type)) taken;
    NEW.annual_leave_taken := COALESCE(round((by_type ->> 'ANNUAL')::numeric), 0);
    NEW.casual_leave_taken := COALESCE(round((by_type ->> 'CASUAL')::numeric), 0);
    NEW.sick_leave_taken := COALESCE(round((by_type ->> 'SICK')::numeric), 0);
    NEW.leave_summary_json := jsonb_build_object(
      'typeBreakdown', by_type,
      'totalLeaveDays', (SELECT COALESCE(sum(value::numeric), 0) FROM jsonb_each_text(by_type))
    );
  END IF;

  IF caller.role IN ('ADMIN', 'HR') AND caller.organization_id = NEW.organization_id THEN
    is_own := NEW.employee_id = me;
    IF TG_OP = 'UPDATE' THEN
      is_own := is_own OR lower(btrim(OLD.employee_id, E' \t\r\n')) = me;
      waiting_for_boss := OLD.status IN ('DRAFT', 'SELF_REVIEW_SUBMITTED')
        AND COALESCE(OLD.line_manager_id, '') NOT IN ('', me);
    ELSE
      waiting_for_boss := caller.line_manager_id IS NOT NULL AND caller.line_manager_id <> caller.id;
    END IF;
    IF NOT is_own OR (NOT waiting_for_boss AND NOT public.changed_own_manager(caller.id)
                      AND NOT public.has_other_leave_approver(caller.organization_id, caller.id)) THEN
      -- Who finalized it is recorded here, not taken from the browser.
      IF NEW.status = 'COMPLETED' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'COMPLETED') THEN
        NEW.finalized_by := me;
      ELSIF TG_OP = 'UPDATE' THEN
        NEW.finalized_by := OLD.finalized_by;
      ELSE
        NEW.finalized_by := NULL;
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.employee_id IS DISTINCT FROM me OR NEW.status IS DISTINCT FROM 'DRAFT'
       OR NEW.self_ratings IS NOT NULL OR NEW.manager_ratings IS NOT NULL
       OR NEW.hr_overall_rating IS NOT NULL OR NEW.hr_final_remarks IS NOT NULL
       OR NEW.finalized_by IS NOT NULL OR NEW.completed_at IS NOT NULL THEN
      RAISE EXCEPTION 'You can only start your own review as a draft';
    END IF;
    SELECT id::text, name INTO NEW.line_manager_id, NEW.manager_name FROM profiles
      WHERE id = caller.line_manager_id AND organization_id = caller.organization_id;
    NEW.line_manager_id := COALESCE(NEW.line_manager_id, '');
    NEW.manager_name := COALESCE(NEW.manager_name, '');
    RETURN NEW;
  END IF;

  IF OLD.employee_id = me AND OLD.status = 'DRAFT' AND NEW.status = 'SELF_REVIEW_SUBMITTED'
     AND (to_jsonb(NEW) - self_fields) = (to_jsonb(OLD) - self_fields) THEN
    RETURN NEW;
  END IF;
  IF OLD.line_manager_id = me AND OLD.employee_id <> me
     AND OLD.status = 'SELF_REVIEW_SUBMITTED' AND NEW.status = 'MANAGER_REVIEWED'
     AND (to_jsonb(NEW) - manager_fields) = (to_jsonb(OLD) - manager_fields) THEN
    RETURN NEW;
  END IF;
  IF is_own THEN
    RAISE EXCEPTION 'Another HR or Admin must act on your own review';
  END IF;
  RAISE EXCEPTION 'Only the employee, their manager, HR or an Admin can make this change';
END;
$$;

-- Only ADMIN/HR can delete reviews (0002), so this only has to stop them deleting their own.
CREATE OR REPLACE FUNCTION public.protect_own_review_delete()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_super_admin()
     AND lower(btrim(OLD.employee_id, E' \t\r\n')) = auth.uid()::text
     AND OLD.status IS DISTINCT FROM 'DRAFT'
     AND public.has_other_leave_approver(OLD.organization_id, auth.uid()) THEN
    RAISE EXCEPTION 'Another HR or Admin must act on your own review';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_own_review_delete ON public.performance_reviews;
CREATE TRIGGER trg_protect_own_review_delete
  BEFORE DELETE ON public.performance_reviews
  FOR EACH ROW EXECUTE FUNCTION public.protect_own_review_delete();

DROP TRIGGER IF EXISTS trg_audit_performance_reviews ON public.performance_reviews;
CREATE TRIGGER trg_audit_performance_reviews
  AFTER INSERT OR UPDATE OR DELETE ON public.performance_reviews
  FOR EACH ROW EXECUTE FUNCTION public.fn_audit_row();

-- ── profiles ────────────────────────────────────────────────────────────────────────────────
-- Also applies to the service role, because create-employee passes these ids on from the browser.
CREATE OR REPLACE FUNCTION public.check_profile_links()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  is_new boolean := TG_OP = 'INSERT';
BEGIN
  IF NEW.line_manager_id IS NOT NULL AND (is_new OR NEW.line_manager_id IS DISTINCT FROM OLD.line_manager_id)
     AND NOT EXISTS (SELECT 1 FROM profiles WHERE id = NEW.line_manager_id AND organization_id = NEW.organization_id) THEN
    RAISE EXCEPTION 'The manager does not belong to this organization';
  END IF;
  IF NEW.team_id IS NOT NULL AND (is_new OR NEW.team_id IS DISTINCT FROM OLD.team_id)
     AND NOT EXISTS (SELECT 1 FROM teams WHERE id = NEW.team_id AND organization_id = NEW.organization_id) THEN
    RAISE EXCEPTION 'The team does not belong to this organization';
  END IF;
  IF NEW.shift_id IS NOT NULL AND (is_new OR NEW.shift_id IS DISTINCT FROM OLD.shift_id)
     AND NOT EXISTS (SELECT 1 FROM shifts WHERE id = NEW.shift_id AND organization_id = NEW.organization_id) THEN
    RAISE EXCEPTION 'The shift does not belong to this organization';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_check_profile_links ON public.profiles;
CREATE TRIGGER trg_check_profile_links
  BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.check_profile_links();

COMMIT;
