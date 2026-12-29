-- Migration 0063: push subscriptions, AI report queries and the audit trail
--
-- 1. push_subscriptions accepts only addresses of real push services, at most 20 per user, and
--    always belongs to the user's own organization.
-- 2. AI report queries run read-only, as a role that can read the four report views and nothing
--    else, and may call only a short list of functions.
-- 3. The audit trail names the person when an Edge Function acts for a signed-in ADMIN or HR.
--
-- Safe to run more than once. Apply by hand in the Supabase SQL Editor (same as 0040-0062).

BEGIN;

-- ── push subscriptions ──────────────────────────────────────────────────────────────────────
-- Keep the hosts in step with supabase/functions/_shared/webPush.ts. NOT VALID: old rows stay,
-- and the function skips the ones that do not match.
ALTER TABLE public.push_subscriptions DROP CONSTRAINT IF EXISTS push_subscriptions_endpoint_check;
ALTER TABLE public.push_subscriptions ADD CONSTRAINT push_subscriptions_endpoint_check CHECK (
  length(endpoint) <= 2000
  AND endpoint ~ '^https://(fcm\.googleapis\.com|android\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)/'
) NOT VALID;

CREATE OR REPLACE FUNCTION public.protect_push_subscription()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Broadcasts to one organization select rows by this column, so the caller never decides it.
  NEW.organization_id := (SELECT organization_id FROM profiles WHERE id = NEW.user_id);
  IF NEW.organization_id IS NULL THEN
    RAISE EXCEPTION 'Push notifications need an organization';
  END IF;
  IF TG_OP = 'INSERT' AND (SELECT count(*) FROM push_subscriptions WHERE user_id = NEW.user_id) >= 20 THEN
    RAISE EXCEPTION 'Too many devices are registered for push notifications';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_protect_push_subscription ON public.push_subscriptions;
CREATE TRIGGER trg_protect_push_subscription
  BEFORE INSERT OR UPDATE ON public.push_subscriptions
  FOR EACH ROW EXECUTE FUNCTION public.protect_push_subscription();

-- Correct old rows that name another organization. The address check applies to updates too, so
-- rows with a wrong address are left alone; the function skips them.
UPDATE public.push_subscriptions s SET organization_id = p.organization_id
FROM public.profiles p
WHERE p.id = s.user_id AND p.organization_id IS NOT NULL
  AND s.organization_id IS DISTINCT FROM p.organization_id
  AND s.endpoint ~ '^https://(fcm\.googleapis\.com|android\.googleapis\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*notify\.windows\.com)/';

-- ── AI report queries ───────────────────────────────────────────────────────────────────────
-- The function belongs to a role without a login and runs with that role's rights. It can read
-- the report views, which their owner fills, and no table, auth data or HTTP function.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ai_report_reader') THEN
    CREATE ROLE ai_report_reader NOLOGIN NOINHERIT;
  END IF;
  EXECUTE format('GRANT ai_report_reader TO %I', current_user);
END;
$$;
GRANT USAGE ON SCHEMA ai_reports TO ai_report_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA ai_reports TO ai_report_reader;
GRANT USAGE ON SCHEMA public TO ai_report_reader;
GRANT EXECUTE ON FUNCTION public.is_super_admin() TO ai_report_reader;

CREATE OR REPLACE FUNCTION public.ai_admin_query(p_sql text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ai_reports, pg_temp
AS $$
DECLARE
  v_sql    text := btrim(coalesce(p_sql, ''), E' \t\n\r;');
  v_code   text;
  v_call   text;
  v_result jsonb;
BEGIN
  IF NOT public.is_super_admin() THEN
    RAISE EXCEPTION 'Only SUPER_ADMIN may run report queries' USING errcode = '42501';
  END IF;
  IF v_sql = '' THEN
    RAISE EXCEPTION 'No query supplied';
  END IF;

  -- The checks read the query without its text values, so 'Versatile (Create) Ltd' is no problem.
  -- Backslashes, $ quotes and comments could hide where a text value ends.
  v_code := regexp_replace(v_sql, '''[^'']*''|("[^"]*")', ' \1 ', 'g');
  IF position(E'\\' IN v_sql) > 0 OR v_code ~ '''|\$|--|/\*' THEN
    RAISE EXCEPTION 'Backslashes, $ and comments are not allowed in report queries';
  END IF;
  -- System catalogs hold settings such as the secret of the scheduled jobs.
  IF v_code ~* '(\m|")(pg_|information_schema)' THEN
    RAISE EXCEPTION 'System tables are not allowed in report queries';
  END IF;

  -- Column names in quotes may contain any text, such as "Admins (all)".
  v_code := regexp_replace(v_code, '"[^"]*"', '"q"', 'g');
  IF position(';' IN v_code) > 0 THEN
    RAISE EXCEPTION 'Only a single statement is allowed';
  END IF;
  IF v_code !~* '^\s*(select|with)\M' THEN
    RAISE EXCEPTION 'Only SELECT queries are allowed';
  END IF;
  IF v_code ~* '\m(insert|update|delete|drop|alter|create|grant|revoke|truncate|copy|call|do|vacuum|reindex|refresh|listen|notify|prepare|lock|set|reset|into)\M' THEN
    RAISE EXCEPTION 'Only read-only SELECT queries are allowed';
  END IF;

  -- Every "name (" must be a keyword or a function on this list.
  FOR v_call IN
    SELECT lower(m[1]) FROM regexp_matches(v_code, '([A-Za-z_][A-Za-z0-9_]*|")\s*\(', 'g') AS m
  LOOP
    IF v_call <> ALL (ARRAY[
      'select', 'from', 'join', 'lateral', 'on', 'using', 'where', 'and', 'or', 'not', 'in', 'exists', 'any',
      'all', 'some', 'case', 'when', 'then', 'else', 'as', 'by', 'having', 'over', 'filter', 'group', 'distinct',
      'values', 'union', 'except', 'intersect', 'between', 'like', 'ilike', 'is', 'limit', 'offset', 'materialized',
      'sets', 'rollup', 'cube', 'numeric', 'decimal', 'varchar', 'char', 'timestamp', 'timestamptz',
      'count', 'sum', 'avg', 'min', 'max', 'stddev', 'variance', 'mode', 'bool_and', 'bool_or', 'array_agg',
      'string_agg', 'percentile_cont', 'percentile_disc', 'row_number', 'rank', 'dense_rank', 'ntile', 'lag',
      'lead', 'first_value', 'last_value', 'coalesce', 'nullif', 'greatest', 'least', 'cast', 'round', 'ceil',
      'ceiling', 'floor', 'trunc', 'abs', 'mod', 'lower', 'upper', 'initcap', 'length', 'char_length', 'trim',
      'btrim', 'ltrim', 'rtrim', 'substring', 'substr', 'left', 'right', 'concat', 'concat_ws', 'replace',
      'split_part', 'position', 'strpos', 'starts_with', 'now', 'date', 'date_trunc', 'date_part', 'extract', 'age',
      'to_char', 'to_date', 'make_interval', 'array_length', 'cardinality'
    ]) THEN
      RAISE EXCEPTION 'The function % is not allowed in report queries', v_call;
    END IF;
  END LOOP;

  -- A generated query should never be able to sit on a connection, or to write.
  SET LOCAL statement_timeout = '8s';
  SET LOCAL transaction_read_only = on;

  EXECUTE format(
    'select coalesce(jsonb_agg(t), ''[]''::jsonb) from (select * from (%s) q limit 200) t',
    v_sql
  ) INTO v_result;

  RETURN v_result;
END;
$$;

-- A role needs CREATE on the schema for a moment to become the owner of the function.
GRANT CREATE ON SCHEMA public TO ai_report_reader;
ALTER FUNCTION public.ai_admin_query(text) OWNER TO ai_report_reader;
REVOKE CREATE ON SCHEMA public FROM ai_report_reader;
REVOKE ALL ON FUNCTION public.ai_admin_query(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ai_admin_query(text) TO authenticated;

COMMENT ON FUNCTION public.ai_admin_query(text) IS
  'Runs a single read-only SELECT against the ai_reports views as the role ai_report_reader. SUPER_ADMIN only. Capped at 200 rows.';

-- Only the function reads the views now.
ALTER DEFAULT PRIVILEGES IN SCHEMA ai_reports REVOKE SELECT ON TABLES FROM authenticated;
REVOKE ALL ON ALL TABLES IN SCHEMA ai_reports FROM authenticated;
REVOKE ALL ON SCHEMA ai_reports FROM authenticated;

-- ── audit trail ─────────────────────────────────────────────────────────────────────────────
-- Edge Functions send the id of the person they act for in the header x-actor-id. Only the
-- service role is believed. A missing or broken header must never stop the write itself.
CREATE OR REPLACE FUNCTION public.audit_actor()
RETURNS uuid
LANGUAGE plpgsql STABLE
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL THEN
    RETURN auth.uid();
  END IF;
  IF auth.role() = 'service_role' THEN
    RETURN nullif(nullif(current_setting('request.headers', true), '')::json ->> 'x-actor-id', '')::uuid;
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;

-- Same as 0026, but the actor comes from audit_actor().
CREATE OR REPLACE FUNCTION public.fn_audit_row()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old      jsonb := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  v_new      jsonb := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  v_changed  text[];
  v_org      uuid;
  v_actor    uuid := public.audit_actor();
  v_role     text;
  v_actorg   uuid;
  v_recid    text;
BEGIN
  -- Identify the row and its tenant from the full images, before narrowing to a diff below.
  -- `organizations` has no organization_id column: its own id is the tenant key.
  IF TG_TABLE_NAME = 'organizations' THEN
    v_org := coalesce((v_new ->> 'id')::uuid, (v_old ->> 'id')::uuid);
  ELSE
    v_org := coalesce((v_new ->> 'organization_id')::uuid, (v_old ->> 'organization_id')::uuid);
  END IF;

  v_recid := coalesce(v_new ->> 'id', v_old ->> 'id');

  -- On UPDATE, keep only the fields that differ, and skip writes that changed nothing.
  -- `updated` differs on every touch, so it does not count.
  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(key ORDER BY key) INTO v_changed
    FROM jsonb_each(v_new)
    WHERE v_new -> key IS DISTINCT FROM v_old -> key
      AND key NOT IN ('updated', 'created');

    IF v_changed IS NULL THEN
      RETURN NEW;
    END IF;

    v_old := (SELECT jsonb_object_agg(k, v_old -> k) FROM unnest(v_changed) AS k);
    v_new := (SELECT jsonb_object_agg(k, v_new -> k) FROM unnest(v_changed) AS k);
  END IF;

  IF v_actor IS NOT NULL THEN
    SELECT role, organization_id INTO v_role, v_actorg
    FROM public.profiles WHERE id = v_actor;
  END IF;

  INSERT INTO public.audit_logs (
    actor_id, actor_role, actor_org_id, organization_id,
    table_name, record_id, action, changed_fields, old_data, new_data
  ) VALUES (
    v_actor, coalesce(v_role, 'SERVICE_ROLE'), v_actorg, v_org,
    TG_TABLE_NAME, v_recid, TG_OP, v_changed, v_old, v_new
  );

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

COMMIT;
