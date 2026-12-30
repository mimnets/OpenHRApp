// OpenHRApp — Review Cycle Transition Cron
// Schedule: 0 0 * * * (daily midnight UTC)
//
// Follows the review dates, like src/hooks/review/usePerformanceReview.ts. start_date and end_date are
// only the period under review. Needs migration 0064 (review_cycles.status).
//
// 1. Opens UPCOMING cycles where review_start_date <= today, unless the deadline has passed.
//    Notifies employees + managers + HR.
// 2. Closes OPEN cycles where review_end_date < today. Without a deadline, HR closes them.
//    Notifies relevant parties.
// 3. Sends deadline reminders (3d, 1d before review_end_date) to employees with DRAFT
//    reviews and managers with pending reviews.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { cleanName, htmlName } from '../_shared/emailSafety.ts';

const FROM_EMAIL = 'OpenHRApp <noreply@openhrapp.com>';

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function sendEmail(resendKey: string, to: string, subject: string, html: string) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: FROM_EMAIL, to: [to], subject, html }),
  });
  if (!res.ok) console.error(`[cron-review] Resend ${res.status}: ${await res.text()}`);
}

Deno.serve(async (req: Request) => {
  const cronSecret = Deno.env.get('CRON_SECRET');
  if (req.headers.get('Authorization') !== `Bearer ${cronSecret}`) {
    return jsonResponse(401, { success: false, message: 'Unauthorized' });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const resendKey = Deno.env.get('RESEND_API_KEY');
  const admin = createClient(supabaseUrl, serviceKey);

  const todayStr = new Date().toISOString().slice(0, 10);
  let opened = 0, closed = 0, reminded = 0;

  // performance_reviews.employee_id and line_manager_id hold the profile id, not the staff number.

  // ── 1. Open cycles that should start ────────────────────────────────────────
  const { data: toOpen, error: openErr } = await admin
    .from('review_cycles')
    .select('id, organization_id, name, review_end_date')
    .eq('status', 'UPCOMING')
    .lte('review_start_date', todayStr);
  if (openErr) console.error('[cron-review] Could not load cycles to open:', openErr.message);

  for (const cycle of toOpen ?? []) {
    if (cycle.review_end_date && cycle.review_end_date < todayStr) continue;
    const { error } = await admin.from('review_cycles')
      .update({ status: 'OPEN', is_active: true, updated: new Date().toISOString() }).eq('id', cycle.id);
    if (error) { console.error(`[cron-review] Could not open cycle ${cycle.id}:`, error.message); continue; }
    opened++;
    console.log(`[cron-review] Opened cycle: ${cycle.name}`);

    // Notify all active employees + HR/ADMIN in org.
    const { data: profiles } = await admin
      .from('profiles').select('id, name, role')
      .eq('organization_id', cycle.organization_id)
      .eq('status', 'ACTIVE');

    for (const p of profiles ?? []) {
      const isHR = p.role === 'ADMIN' || p.role === 'HR';
      await admin.from('notifications').insert({
        user_id: p.id,
        organization_id: cycle.organization_id,
        type: 'REVIEW',
        title: 'Performance Review Cycle Open',
        message: isHR
          ? `Review cycle "${cycle.name}" is now open. Manage employee reviews.`
          : `Review cycle "${cycle.name}" is open. Please complete your self-assessment.`,
        is_read: false,
        priority: isHR ? 'HIGH' : 'NORMAL',
        action_url: 'performance-review',
      });
    }
  }

  // ── 2. Close cycles that have ended ─────────────────────────────────────────
  const { data: toClose, error: closeErr } = await admin
    .from('review_cycles')
    .select('id, organization_id, name')
    .eq('status', 'OPEN')
    .lt('review_end_date', todayStr);
  if (closeErr) console.error('[cron-review] Could not load cycles to close:', closeErr.message);

  for (const cycle of toClose ?? []) {
    const { error } = await admin.from('review_cycles')
      .update({ status: 'CLOSED', is_active: false, updated: new Date().toISOString() }).eq('id', cycle.id);
    if (error) { console.error(`[cron-review] Could not close cycle ${cycle.id}:`, error.message); continue; }
    closed++;
    console.log(`[cron-review] Closed cycle: ${cycle.name}`);

    // Notify employees with incomplete (DRAFT) reviews.
    const { data: draftReviews } = await admin
      .from('performance_reviews')
      .select('employee_id')
      .eq('cycle_id', cycle.id)
      .eq('status', 'DRAFT');

    for (const rev of draftReviews ?? []) {
      const { data: empProfile } = await admin
        .from('profiles').select('id').eq('id', rev.employee_id)
        .eq('organization_id', cycle.organization_id).maybeSingle();
      if (!empProfile) continue;

      await admin.from('notifications').insert({
        user_id: empProfile.id,
        organization_id: cycle.organization_id,
        type: 'REVIEW',
        title: 'Review Cycle Closed',
        message: `Review cycle "${cycle.name}" has closed. Your self-assessment was not submitted.`,
        is_read: false,
        priority: 'HIGH',
        action_url: 'performance-review',
      });
    }

    // Notify HR/ADMIN.
    const { data: hrProfiles } = await admin
      .from('profiles').select('id').eq('organization_id', cycle.organization_id).in('role', ['ADMIN', 'HR']);
    for (const p of hrProfiles ?? []) {
      await admin.from('notifications').insert({
        user_id: p.id,
        organization_id: cycle.organization_id,
        type: 'REVIEW',
        title: 'Review Cycle Closed',
        message: `Review cycle "${cycle.name}" has ended.`,
        is_read: false,
        priority: 'NORMAL',
        action_url: 'performance-review',
      });
    }
  }

  // ── 3. Deadline reminders: 3d and 1d before review_end_date ─────────────────
  for (const daysLeft of [3, 1]) {
    const targetDate = new Date();
    targetDate.setUTCDate(targetDate.getUTCDate() + daysLeft);
    const targetStr = targetDate.toISOString().slice(0, 10);

    const { data: nearDeadlineCycles } = await admin
      .from('review_cycles')
      .select('id, organization_id, name')
      .eq('status', 'OPEN')
      .eq('is_active', true)
      .eq('review_end_date', targetStr);

    for (const cycle of nearDeadlineCycles ?? []) {
      // Remind employees with DRAFT reviews.
      const { data: pendingReviews } = await admin
        .from('performance_reviews').select('employee_id')
        .eq('cycle_id', cycle.id).eq('status', 'DRAFT');

      for (const rev of pendingReviews ?? []) {
        const { data: empProfile } = await admin
          .from('profiles').select('id, name')
          .eq('id', rev.employee_id).eq('organization_id', cycle.organization_id)
          .neq('status', 'INACTIVE').maybeSingle();
        if (!empProfile) continue;

        await admin.from('notifications').insert({
          user_id: empProfile.id,
          organization_id: cycle.organization_id,
          type: 'REVIEW',
          title: `Review deadline in ${daysLeft} day${daysLeft > 1 ? 's' : ''}`,
          message: `Self-assessment for "${cycle.name}" is due in ${daysLeft} day${daysLeft > 1 ? 's' : ''}.`,
          is_read: false,
          priority: daysLeft === 1 ? 'URGENT' : 'HIGH',
          action_url: 'performance-review',
        });

        if (resendKey) {
          // One lookup per person: listUsers() returns only the first page of all accounts.
          const { data: login } = await admin.auth.admin.getUserById(empProfile.id);
          const email = login?.user?.email;
          if (email) {
            await sendEmail(
              resendKey, email,
              `Review deadline in ${daysLeft} day${daysLeft > 1 ? 's' : ''} — ${cleanName(cycle.name)}`,
              `<p>Dear ${htmlName(empProfile.name, 'Team Member')},</p>
               <p>Your self-assessment for <strong>${htmlName(cycle.name)}</strong> is due in <strong>${daysLeft} day${daysLeft > 1 ? 's' : ''}</strong>. Please log in to complete it.</p>`,
            );
          }
        }
        reminded++;
      }

      // Remind managers with SELF_REVIEW_SUBMITTED reviews pending their action.
      const { data: managerPending } = await admin
        .from('performance_reviews').select('line_manager_id')
        .eq('cycle_id', cycle.id).eq('status', 'SELF_REVIEW_SUBMITTED');

      const managerIds = [...new Set((managerPending ?? []).map((r) => r.line_manager_id).filter(Boolean))];
      for (const mgr of managerIds) {
        const { data: mgrProfile } = await admin
          .from('profiles').select('id, name')
          .eq('id', mgr).eq('organization_id', cycle.organization_id).maybeSingle();
        if (!mgrProfile) continue;

        await admin.from('notifications').insert({
          user_id: mgrProfile.id,
          organization_id: cycle.organization_id,
          type: 'REVIEW',
          title: `Review deadline in ${daysLeft} day${daysLeft > 1 ? 's' : ''}`,
          message: `You have pending manager reviews for "${cycle.name}" due in ${daysLeft} day${daysLeft > 1 ? 's' : ''}.`,
          is_read: false,
          priority: daysLeft === 1 ? 'URGENT' : 'HIGH',
          action_url: 'performance-review',
        });
        reminded++;
      }
    }
  }

  console.log(`[cron-review] Done. opened=${opened} closed=${closed} reminded=${reminded}`);
  return jsonResponse(200, { success: true, opened, closed, reminded });
});
