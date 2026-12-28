// OpenHRApp — Notify Admins Email Edge Function
// Sends one of two notices about an organization's plan request:
//   SUPER_ADMINS — an organization's ADMIN or HR made a request
//   ORG_ADMINS   — a SUPER_ADMIN approved or rejected it
// Called from client-side upgrade.service.ts (which cannot access RESEND_API_KEY).
//
// The caller chooses only the audience. The text is written here from the stored request, because
// text from the request body would let any customer send mail in our name. Older app versions
// still send subject and html; both are ignored.
// Deno runtime (Supabase Edge Functions)

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { denyBlockedCaller } from '../_shared/employeeAccess.ts';
import { claimEmailEvent, cleanName, htmlName, releaseEmailEvent } from '../_shared/emailSafety.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const FROM_EMAIL = 'OpenHRApp <noreply@openhrapp.com>';

// A notice follows the action at once, so an older request is not what the caller means.
const RECENT_MS = 15 * 60_000;

const TYPE_LABELS: Record<string, string> = {
  DONATION: 'Donation',
  TRIAL_EXTENSION: 'Trial Extension',
  AD_SUPPORTED: 'Ad-Supported',
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// ── Main handler ────────────────────────────────────────────────────────────
Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ message: 'Method not allowed' }), {
      status: 405, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  const resendKey = Deno.env.get('RESEND_API_KEY');
  if (!resendKey) {
    return new Response(JSON.stringify({ message: 'Email not configured' }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) {
    return new Response(JSON.stringify({ message: 'Missing Authorization header' }), {
      status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  const supabaseUrl  = Deno.env.get('SUPABASE_URL')!;
  const serviceRole  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const adminClient  = createClient(supabaseUrl, serviceRole);

  // Verify the caller's JWT
  const token = authHeader.replace('Bearer ', '');
  const { data: { user: caller }, error: authErr } = await adminClient.auth.getUser(token);
  if (authErr || !caller) {
    return new Response(JSON.stringify({ message: 'Invalid token' }), {
      status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  try {
    const body = await req.json().catch(() => ({}));
    const target = body?.target;
    if (target !== 'SUPER_ADMINS' && target !== 'ORG_ADMINS') {
      return json(400, { message: 'Invalid target. Use SUPER_ADMINS or ORG_ADMINS' });
    }

    // ── Authorize the caller ─────────────────────────────────────────────
    const { data: callerProfile } = await adminClient
      .from('profiles')
      .select('role, organization_id, status')
      .eq('id', caller.id)
      .maybeSingle();

    const role = callerProfile?.role ?? '';
    const allowed = target === 'SUPER_ADMINS' ? ['ADMIN', 'HR'].includes(role) : role === 'SUPER_ADMIN';
    if (!allowed) {
      console.warn(`[NotifyAdminsEmail] Unauthorized ${target} send attempted by ${caller.id}`);
      return json(403, { message: 'Forbidden' });
    }

    const blocked = await denyBlockedCaller(adminClient, callerProfile!);
    if (blocked) return json(blocked.status, { message: blocked.message });

    // ── Find the stored request this notice is about ─────────────────────
    const orgId = target === 'SUPER_ADMINS' ? callerProfile!.organization_id : body.orgId;
    if (typeof orgId !== 'string' || !orgId) return json(400, { message: 'Organization is missing' });

    const { data: org } = await adminClient
      .from('organizations').select('name, is_demo, subscription_status').eq('id', orgId).maybeSingle();
    if (!org) return json(404, { message: 'Organization not found' });
    // The public demo must not be able to send mail.
    if (org.is_demo) return json(200, { sent: 0, message: 'The demo sends no email' });

    const since = new Date(Date.now() - RECENT_MS).toISOString();
    let subject: string, html: string, eventId: string;

    if (target === 'SUPER_ADMINS') {
      const { data: request } = await adminClient
        .from('upgrade_requests').select('id, request_type')
        .eq('organization_id', orgId).eq('status', 'PENDING').gte('created', since)
        .order('created', { ascending: false }).limit(1).maybeSingle();

      // Switching to the free plan with ads changes the organization and stores no request.
      const type = request?.request_type ?? (org.subscription_status === 'AD_SUPPORTED' ? 'AD_SUPPORTED' : null);
      if (!type) return json(409, { message: 'No recent request found' });

      const label = TYPE_LABELS[type] ?? 'Plan';
      eventId = request ? `${request.id}:PENDING` : `${orgId}:AD_SUPPORTED:${new Date().toISOString().slice(0, 10)}`;
      subject = `New ${label} request from ${cleanName(org.name, 'an organization')}`;
      html = `
        <h2>New ${label} Request</h2>
        <p><strong>${htmlName(org.name, 'An organization')}</strong> has submitted a ${label.toLowerCase()} request.</p>
        <p style="margin-top:16px">
          <a href="https://app.openhr.app" style="color:#4f46e5">Open Super Admin Dashboard</a>
        </p>`;
    } else {
      const { data: request } = await adminClient
        .from('upgrade_requests').select('id, request_type, status, processed_at')
        .eq('organization_id', orgId).in('status', ['APPROVED', 'REJECTED']).gte('processed_at', since)
        .order('processed_at', { ascending: false }).limit(1).maybeSingle();
      if (!request) return json(409, { message: 'No recent decision found' });

      const label = TYPE_LABELS[request.request_type] ?? 'Plan';
      const approved = request.status === 'APPROVED';
      eventId = `${request.id}:${request.status}:${request.processed_at}`;
      subject = `${label} request ${approved ? 'approved' : 'rejected'}`;
      html = approved
        ? `
        <h2>${label} Request Approved</h2>
        <p>Your ${label.toLowerCase()} request has been <strong>approved</strong>.</p>
        <p>Your organization's subscription status has been updated accordingly.</p>`
        : `
        <h2>${label} Request Rejected</h2>
        <p>Your ${label.toLowerCase()} request has been <strong>rejected</strong>.</p>
        <p>Please contact support if you have any questions.</p>`;
    }

    // ── Resolve target profiles ──────────────────────────────────────────
    const recipients = adminClient.from('profiles').select('id, email').neq('status', 'INACTIVE');
    const { data: found } = target === 'SUPER_ADMINS'
      ? await recipients.eq('role', 'SUPER_ADMIN')
      : await recipients.eq('organization_id', orgId).in('role', ['ADMIN', 'HR']);
    const profiles: Array<{ id: string; email: string | null }> = found ?? [];
    if (profiles.length === 0) return json(200, { sent: 0, message: 'No recipients found' });

    // ── Send each notice once ────────────────────────────────────────────
    const { result: claim, key: eventKey } = await claimEmailEvent(adminClient, {
      kind: target === 'SUPER_ADMINS' ? 'plan-request' : 'plan-decision',
      id: eventId,
      organizationId: orgId,
      callerId: caller.id,
      maxPerHour: target === 'SUPER_ADMINS' ? 5 : 200,
    });
    if (claim === 'duplicate') return json(200, { sent: 0, message: 'Already sent' });
    if (claim === 'limited') return json(429, { message: 'Too many requests. Please try again later.' });
    if (claim !== 'ok') {
      console.error('[NotifyAdminsEmail] email_events is not usable');
      return json(500, { message: 'Could not record the notice' });
    }

    // ── Send emails ──────────────────────────────────────────────────────
    let sent = 0;
    let failed = 0;

    for (const profile of profiles) {
      if (!profile.email) {
        console.warn(`[NotifyAdminsEmail] Profile ${profile.id} has no email — skipping`);
        continue;
      }
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${resendKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: FROM_EMAIL,
            to: [profile.email],
            subject,
            html,
          }),
        });
        if (res.ok) {
          sent++;
        } else {
          failed++;
          console.error(`[NotifyAdminsEmail] Failed for ${profile.id}: ${res.status} ${await res.text()}`);
        }
      } catch (e) {
        failed++;
        console.error(`[NotifyAdminsEmail] Error for ${profile.id}:`, e);
      }
    }

    if (sent === 0) await releaseEmailEvent(adminClient, eventKey);

    return new Response(
      JSON.stringify({ sent, failed, message: `Sent ${sent}, failed ${failed}` }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );

  } catch (err) {
    console.error('[NotifyAdminsEmail] Unhandled error:', err);
    return new Response(
      JSON.stringify({ message: 'Internal Server Error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
    );
  }
});
