// OpenHRApp — Delete Employee Edge Function
// Requires ADMIN / HR / SUPER_ADMIN caller.
// Uses service role to delete the auth.users record, which cascades to profiles
// and all FK-referenced rows (notifications, etc.).
// This properly cleans up the auth record — unlike the client-side delete which
// only removes the profiles row and leaves the auth.users record orphaned.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { actingFor, denyBlockedCaller, denyTargetAccess } from '../_shared/employeeAccess.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonError(405, 'Method not allowed');
  }

  try {
    // Verify caller JWT
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return jsonError(401, 'Missing Authorization header');

    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

    const anonClient = createClient(
      supabaseUrl,
      anonKey,
      { global: { headers: { Authorization: authHeader } } },
    );

    const { data: { user: caller }, error: authErr } = await anonClient.auth.getUser();
    if (authErr || !caller) return jsonError(401, 'Invalid token');

    const adminClient = createClient(supabaseUrl, serviceRoleKey, actingFor(caller.id));

    // Fetch caller's profile to verify role + org
    const { data: callerProfile, error: profileErr } = await adminClient
      .from('profiles')
      .select('role, organization_id, status')
      .eq('id', caller.id)
      .single();

    if (profileErr || !callerProfile) return jsonError(403, 'Caller profile not found');
    if (!['ADMIN', 'HR', 'SUPER_ADMIN'].includes(callerProfile.role)) {
      return jsonError(403, 'Only ADMIN or HR can delete employees');
    }
    const blocked = await denyBlockedCaller(adminClient, callerProfile);
    if (blocked) return jsonError(blocked.status, blocked.message);

    const body = await req.json().catch(() => ({}));
    const userId = body?.userId?.toString()?.trim() ?? '';
    if (!userId) return jsonError(400, 'Missing required field: userId');

    // Prevent self-deletion
    if (userId === caller.id) {
      return jsonError(400, 'You cannot delete your own account');
    }

    // Resolve target profile and check that the caller may act on it (super admins bypass).
    const { data: targetProfile, error: targetErr } = await adminClient
      .from('profiles')
      .select('organization_id, role')
      .eq('id', userId)
      .single();

    if (targetErr || !targetProfile) return jsonError(404, 'Employee not found');

    const denial = denyTargetAccess(callerProfile, targetProfile, { removesAccess: true });
    if (denial) return jsonError(denial.status, denial.message);

    // Prevent deleting the last admin in an organization. Only other ACTIVE admins count,
    // because an offboarded admin cannot run the organization.
    if (targetProfile.role === 'ADMIN' && targetProfile.organization_id) {
      const { count, error: countErr } = await adminClient
        .from('profiles')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', targetProfile.organization_id)
        .eq('role', 'ADMIN')
        .eq('status', 'ACTIVE')
        .neq('id', userId);

      if (countErr || count === null) {
        console.error('[DELETE-EMPLOYEE] Admin count failed:', countErr);
        return jsonError(500, 'Could not check the remaining admins. Please try again.');
      }
      if (count < 1) {
        return jsonError(400, 'Cannot delete the last admin of an organization. Promote another user to ADMIN first.');
      }
    }

    // Delete the auth user — ON DELETE CASCADE on profiles.id references auth.users(id)
    // handles removing the profiles row and all FK-referenced child rows.
    const { error: deleteErr } = await adminClient.auth.admin.deleteUser(userId);
    if (deleteErr) {
      console.error('[DELETE-EMPLOYEE] Failed to delete auth user:', deleteErr);
      return jsonError(400, 'Failed to delete user: ' + deleteErr.message);
    }

    // The auth server deletes the rows, so the audit trail could not see who asked for it.
    const { error: auditErr } = await adminClient
      .from('audit_logs')
      .update({ actor_id: caller.id, actor_role: callerProfile.role, actor_org_id: callerProfile.organization_id })
      .in('table_name', ['profiles', 'profile_private'])
      .eq('record_id', userId)
      .eq('action', 'DELETE')
      .is('actor_id', null);
    if (auditErr) console.error('[DELETE-EMPLOYEE] Audit entry has no actor:', auditErr.message);

    return new Response(
      JSON.stringify({ success: true, userId }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );

  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error('[DELETE-EMPLOYEE]', msg);
    return jsonError(500, msg);
  }
});

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ message }), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
