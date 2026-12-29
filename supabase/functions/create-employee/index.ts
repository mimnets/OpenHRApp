// OpenHRApp — Create Employee Edge Function
// Requires ADMIN or HR caller. Uses service role to create auth.users + profile.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { actingFor, denyBlockedCaller, denyRoleAssignment } from '../_shared/employeeAccess.ts';
import { claimEmailEvent, releaseEmailEvent } from '../_shared/emailSafety.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonError(405, 'Method not allowed');
  }

  // Verify caller JWT
  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return jsonError(401, 'Missing Authorization header');

  const anonClient = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
    { global: { headers: { Authorization: authHeader } } },
  );

  const { data: { user: caller }, error: authErr } = await anonClient.auth.getUser();
  if (authErr || !caller) return jsonError(401, 'Invalid token');

  const adminClient = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
    actingFor(caller.id),
  );

  // Fetch caller's profile to verify role + org
  const { data: callerProfile, error: profileErr } = await adminClient
    .from('profiles')
    .select('role, organization_id, status')
    .eq('id', caller.id)
    .single();

  if (profileErr || !callerProfile) return jsonError(403, 'Caller profile not found');
  if (!['ADMIN', 'HR', 'SUPER_ADMIN'].includes(callerProfile.role)) {
    return jsonError(403, 'Only ADMIN or HR can create employees');
  }
  const blocked = await denyBlockedCaller(adminClient, callerProfile);
  if (blocked) return jsonError(blocked.status, blocked.message);

  // Anyone can use the public demo, and a new account would block its email address for good.
  if (callerProfile.organization_id) {
    const { data: org, error: orgErr } = await adminClient
      .from('organizations')
      .select('is_demo')
      .eq('id', callerProfile.organization_id)
      .maybeSingle();
    if (orgErr || !org) return jsonError(500, 'Could not check your organization. Please try again.');
    if (org.is_demo) return jsonError(403, 'Adding employees is turned off in the live demo.');
  }

  try {
    const formData = await req.formData();
    const email       = formData.get('email')?.toString()?.trim().toLowerCase() ?? '';
    const password    = formData.get('password')?.toString() ?? '';
    const name        = formData.get('name')?.toString()?.trim() ?? '';
    const role        = (formData.get('role')?.toString() ?? 'EMPLOYEE').toUpperCase();
    const department  = formData.get('department')?.toString()?.trim() ?? '';
    const designation = formData.get('designation')?.toString()?.trim() ?? '';
    const employeeId  = formData.get('employeeId')?.toString()?.trim() ?? '';
    const lineManagerId = formData.get('lineManagerId')?.toString()?.trim() || null;
    const teamId      = formData.get('teamId')?.toString()?.trim() || null;
    const shiftId     = formData.get('shiftId')?.toString()?.trim() || null;
    const mobile      = formData.get('mobile')?.toString()?.trim() ?? '';
    const joiningDate = formData.get('joiningDate')?.toString()?.trim() || null;
    const avatarFile  = formData.get('avatar') instanceof File ? formData.get('avatar') as File : null;

    if (!email || !password || !name) {
      return jsonError(400, 'Missing required fields: email, password, name');
    }
    if (password.length < 8) {
      return jsonError(400, 'Password must be at least 8 characters');
    }

    // Checked before the auth user exists, so a refused request leaves nothing behind.
    const roleDenial = denyRoleAssignment(callerProfile.role, role);
    if (roleDenial) return jsonError(roleDenial.status, roleDenial.message);

    const orgId = callerProfile.organization_id;
    if (!orgId && callerProfile.role !== 'SUPER_ADMIN') {
      return jsonError(403, 'Your account does not belong to an organization');
    }

    // Limits per organization. New accounts are limited because each one takes an email address.
    // Failures are limited further, because a failure can show that an address has an account
    // elsewhere. Every attempt counts as both until the outcome is known.
    const limit = { organizationId: orgId, callerId: caller.id, perOrganization: true };
    const failure = await claimEmailEvent(adminClient, {
      ...limit, kind: 'create-employee-failed', id: crypto.randomUUID(), maxPerHour: 10,
    });
    if (failure.result === 'limited') {
      return jsonError(429, 'Too many failed attempts. Please try again in an hour.');
    }
    if (failure.result !== 'ok') return jsonError(500, 'Could not start. Please try again.');
    const creation = await claimEmailEvent(adminClient, {
      ...limit, kind: 'create-employee', id: crypto.randomUUID(), maxPerHour: 100,
    });
    if (creation.result !== 'ok') {
      await releaseEmailEvent(adminClient, failure.key);
      return creation.result === 'limited'
        ? jsonError(429, 'Your organization added 100 employees in the last hour. Please try again later.')
        : jsonError(500, 'Could not start. Please try again.');
    }

    // Create auth user
    const { data: authData, error: createErr } = await adminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: false,
      user_metadata: { name },
    });

    if (createErr || !authData.user) {
      console.error('[CREATE-EMPLOYEE] createUser failed:', createErr?.message);
      await releaseEmailEvent(adminClient, creation.key);
      if (createErr?.code === 'weak_password') return jsonError(400, createErr.message);
      const { data: colleague } = await adminClient
        .from('profiles').select('id').eq('email', email).eq('organization_id', orgId).limit(1).maybeSingle();
      return jsonError(400, colleague
        ? 'An employee with this email address already exists in your organization.'
        : 'Could not create this account. Check the email address or use a different one.');
    }

    const userId = authData.user.id;

    // Upload avatar if provided
    let avatarPath: string | null = null;
    if (avatarFile && avatarFile.size > 0) {
      try {
        const path = `${userId}/avatar.webp`;
        const { error: uploadErr } = await adminClient.storage
          .from('avatars')
          .upload(path, avatarFile, { upsert: true, contentType: 'image/webp' });
        if (!uploadErr) avatarPath = path;
      } catch (e) {
        console.warn('[CREATE-EMPLOYEE] Avatar upload failed (non-fatal):', e);
      }
    }

    // Create profile.
    // NOTE: the `on_auth_user_created` trigger (handle_new_user) already inserts a
    // minimal profile row when the auth user is created above, so a plain insert
    // here collides on profiles_pkey. Upsert on `id` to fill in the full details.
    const { error: profileInsertErr } = await adminClient.from('profiles').upsert({
      id:              userId,
      organization_id: orgId,
      name,
      email,
      role,
      employee_id:     employeeId || null,
      department:      department || null,
      designation:     designation || null,
      line_manager_id: lineManagerId,
      team_id:         teamId,
      shift_id:        shiftId,
      mobile:          mobile || null,
      joining_date:    joiningDate,
      avatar:          avatarPath,
      verified:        false,
    }, { onConflict: 'id' });

    if (profileInsertErr) {
      // Rollback auth user
      await adminClient.auth.admin.deleteUser(userId);
      await releaseEmailEvent(adminClient, creation.key);
      return jsonError(400, 'Failed to create profile: ' + profileInsertErr.message);
    }
    await releaseEmailEvent(adminClient, failure.key);

    // admin.createUser does NOT auto-send verification email — trigger it explicitly, and only
    // now that the account is complete. Deleting and re-creating it must not mail without limit.
    const mail = await claimEmailEvent(adminClient, {
      kind: `verify-mail:${email}`, id: crypto.randomUUID(),
      organizationId: orgId, callerId: caller.id, maxPerHour: 3,
    });
    if (mail.result === 'ok') await adminClient.auth.resend({ type: 'signup', email });
    else console.warn(`[CREATE-EMPLOYEE] Verification mail not sent: ${mail.result}`);

    return new Response(
      JSON.stringify({ success: true, userId }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );

  } catch (err) {
    console.error('[CREATE-EMPLOYEE] Unhandled error:', err);
    return jsonError(500, 'Internal Server Error: ' + (err as Error).message);
  }
});

function jsonError(status: number, message: string): Response {
  return new Response(JSON.stringify({ message }), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
