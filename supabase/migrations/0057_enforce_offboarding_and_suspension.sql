-- Migration 0057: enforce offboarding and organization suspension in the database
--
-- Offboarding (profiles.status = 'INACTIVE') and suspension (organizations.subscription_status =
-- 'SUSPENDED') were checked only in the browser. Now:
--
-- 1. The helpers behind the row policies return no role and no organization for an offboarded
--    user or a member of a suspended organization.
-- 2. Tables and files whose policies test only auth.uid() get a restrictive policy on top.
-- 3. Offboarding bans the login and ends its sessions; reactivating lifts the ban.
-- 4. Only the offboarding function (service role) or a SUPER_ADMIN may change profiles.status.
--
-- EXPIRED organizations stay read-only in the browser only: they can move themselves to the free
-- plan with ads (0047), so it is not a security boundary.
--
-- Safe to run more than once. Apply by hand in the Supabase SQL Editor (same as 0040-0056).

BEGIN;

-- ── helpers ─────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.is_super_admin()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE id = auth.uid() AND role = 'SUPER_ADMIN' AND status <> 'INACTIVE'
  )
$$;

CREATE OR REPLACE FUNCTION public.auth_role()
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT COALESCE((
    SELECT p.role
    FROM profiles p
    LEFT JOIN organizations o ON o.id = p.organization_id
    WHERE p.id = auth.uid()
      AND p.status <> 'INACTIVE'
      AND (p.role = 'SUPER_ADMIN' OR o.subscription_status IS DISTINCT FROM 'SUSPENDED')
  ), '')
$$;

CREATE OR REPLACE FUNCTION public.auth_org_id()
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT p.organization_id
  FROM profiles p
  LEFT JOIN organizations o ON o.id = p.organization_id
  WHERE p.id = auth.uid()
    AND p.status <> 'INACTIVE'
    AND (p.role = 'SUPER_ADMIN' OR o.subscription_status IS DISTINCT FROM 'SUSPENDED')
$$;

-- The organization of an active member, suspended or not. Use it only to let the app read the
-- organization's own row, so that it can show the "Account Suspended" page.
CREATE OR REPLACE FUNCTION public.auth_home_org_id()
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT organization_id FROM profiles WHERE id = auth.uid() AND status <> 'INACTIVE'
$$;

-- True for an offboarded user or a member of a suspended organization. A login without a profile
-- is not blocked here; the normal policies already give it nothing.
CREATE OR REPLACE FUNCTION public.caller_is_blocked()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM profiles p
    LEFT JOIN organizations o ON o.id = p.organization_id
    WHERE p.id = auth.uid()
      AND (p.status = 'INACTIVE'
           OR (p.role <> 'SUPER_ADMIN' AND o.subscription_status = 'SUSPENDED'))
  )
$$;

REVOKE ALL ON FUNCTION public.auth_home_org_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.caller_is_blocked() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_home_org_id() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.caller_is_blocked() TO anon, authenticated, service_role;

DROP POLICY IF EXISTS "organizations_select" ON public.organizations;
CREATE POLICY "organizations_select" ON public.organizations FOR SELECT USING (
  public.is_super_admin() OR id = public.auth_home_org_id()
);

-- ── policies that test only auth.uid() ──────────────────────────────────────────────────────
-- Restrictive policies are combined with AND, so they can only take access away.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.notifications', 'public.push_subscriptions', 'public.upgrade_requests',
    'public.content_images', 'public.broadcasts', 'storage.objects'
  ] LOOP
    IF to_regclass(t) IS NULL THEN CONTINUE; END IF;
    EXECUTE format('DROP POLICY IF EXISTS "block_inactive_callers" ON %s', t);
    EXECUTE format(
      'CREATE POLICY "block_inactive_callers" ON %s AS RESTRICTIVE FOR ALL TO authenticated
         USING (NOT (SELECT public.caller_is_blocked()))
         WITH CHECK (NOT (SELECT public.caller_is_blocked()))', t);
  END LOOP;
END $$;

-- ── who may change the status ───────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.protect_profile_status()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status
     AND auth.uid() IS NOT NULL AND NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Use Offboard or Reactivate to change the account status';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_profile_status ON public.profiles;
CREATE TRIGGER trg_protect_profile_status
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.protect_profile_status();

-- ── login follows the status ────────────────────────────────────────────────────────────────
-- Auth refuses to sign in or refresh a banned user. Deleting the sessions also ends open ones.
CREATE OR REPLACE FUNCTION public.sync_login_with_status()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF NEW.status = 'INACTIVE' AND OLD.status IS DISTINCT FROM 'INACTIVE' THEN
    UPDATE auth.users SET banned_until = now() + interval '100 years' WHERE id = NEW.id;
    DELETE FROM auth.sessions WHERE user_id = NEW.id;
  ELSIF OLD.status = 'INACTIVE' AND NEW.status IS DISTINCT FROM 'INACTIVE' THEN
    UPDATE auth.users SET banned_until = NULL WHERE id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_login_with_status ON public.profiles;
CREATE TRIGGER trg_sync_login_with_status
  AFTER UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.sync_login_with_status();

-- People who were offboarded before this migration.
UPDATE auth.users u SET banned_until = now() + interval '100 years'
FROM public.profiles p
WHERE p.id = u.id AND p.status = 'INACTIVE' AND (u.banned_until IS NULL OR u.banned_until < now());
DELETE FROM auth.sessions s USING public.profiles p
WHERE p.id = s.user_id AND p.status = 'INACTIVE';

COMMIT;
