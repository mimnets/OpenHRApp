// OpenHRApp — Attendance Reminders Cron
// Schedule: 3-59/5 * * * * (every 5 min, offset)
//
// 1. Checkout reminders: employees with check_in today but no check_out,
//    and org-local time has passed the reminder threshold
//    (default: officeEndTime from app_config, or 18:00 fallback).
//    Sends one bell notification per employee per day (idempotent via metadata check).
// 2. Upcoming holiday alerts: notifies all employees of holidays tomorrow.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { readHolidays, readObject, readTime, readTimezone } from '../_shared/orgSettings.ts';

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function toLocalTimeStr(date: Date, tz: string): string {
  try {
    return date.toLocaleString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    return `${String(date.getUTCHours()).padStart(2,'0')}:${String(date.getUTCMinutes()).padStart(2,'0')}`;
  }
}

function toLocalDateStr(date: Date, tz: string): string {
  try {
    return date.toLocaleString('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

Deno.serve(async (req: Request) => {
  const cronSecret = Deno.env.get('CRON_SECRET');
  if (req.headers.get('Authorization') !== `Bearer ${cronSecret}`) {
    return jsonResponse(401, { success: false, message: 'Unauthorized' });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const admin = createClient(supabaseUrl, serviceKey);
  const now = new Date();

  const { data: orgs } = await admin
    .from('organizations').select('id, name')
    .neq('subscription_status', 'SUSPENDED');

  let checkoutReminders = 0;
  let holidayAlerts = 0;

  const processOrg = async (org: { id: string; name: string }) => {
    if (org.name === '__SYSTEM__' || org.name === 'Platform') return;

    const { data: cfgRow } = await admin
      .from('settings').select('value')
      .eq('organization_id', org.id).eq('key', 'app_config').maybeSingle();

    const cfg = readObject(cfgRow?.value);

    const timezone = readTimezone(cfg.timezone);
    const officeEndTime = readTime(cfg.officeEndTime, '18:00');
    const orgLocalTime = toLocalTimeStr(now, timezone);
    const orgLocalDate = toLocalDateStr(now, timezone);

    // ── Checkout reminders ───────────────────────────────────────────────────
    // Only send after office end time.
    if (orgLocalTime >= officeEndTime) {
      // Find employees checked in today but no checkout.
      const { data: openSessions } = await admin
        .from('attendance')
        .select('id, employee_id, employee_name')
        .eq('organization_id', org.id)
        .eq('date', orgLocalDate)
        .not('check_in', 'is', null)
        .is('check_out', null)
        .neq('status', 'ABSENT');

      for (const sess of openSessions ?? []) {
        // Idempotent: skip if reminder already sent today.
        const { data: existingNotif } = await admin
          .from('notifications').select('id')
          .eq('organization_id', org.id)
          .eq('type', 'ATTENDANCE')
          .eq('reference_id', `checkout_reminder_${orgLocalDate}_${sess.employee_id}`)
          .maybeSingle();

        if (existingNotif) continue;

        const { data: empProfile } = await admin
          .from('profiles').select('id')
          .eq('id', sess.employee_id).eq('organization_id', org.id).maybeSingle(); // holds the profile id
        if (!empProfile) continue;

        await admin.from('notifications').insert({
          user_id: empProfile.id,
          organization_id: org.id,
          type: 'ATTENDANCE',
          title: 'Don\'t forget to check out!',
          message: `You have an open session from ${orgLocalDate}. Please check out.`,
          is_read: false,
          priority: 'HIGH',
          action_url: 'attendance',
          reference_id: `checkout_reminder_${orgLocalDate}_${sess.employee_id}`,
          reference_type: 'ATTENDANCE_REMINDER',
        });

        checkoutReminders++;
      }
    }

    // ── Tomorrow holiday alerts ──────────────────────────────────────────────
    const tomorrowDate = new Date(now);
    tomorrowDate.setDate(tomorrowDate.getDate() + 1);
    const tomorrowStr = toLocalDateStr(tomorrowDate, timezone);

    const { data: holRow } = await admin
      .from('settings').select('value')
      .eq('organization_id', org.id).eq('key', 'holidays').maybeSingle();

    const holidays = readHolidays(holRow?.value);

    const tomorrowHoliday = holidays.find((h) => h.date === tomorrowStr);
    if (!tomorrowHoliday) return;

    // Check if already alerted.
    const { data: existingAlerts, error: alertErr } = await admin
      .from('notifications').select('id')
      .eq('organization_id', org.id)
      .eq('reference_id', `holiday_alert_${tomorrowStr}`)
      .limit(1); // everyone in the organization has one
    if (alertErr) throw new Error(alertErr.message);
    if (existingAlerts?.length) return;

    const { data: allProfiles } = await admin
      .from('profiles').select('id')
      .eq('organization_id', org.id).eq('status', 'ACTIVE');

    for (const p of allProfiles ?? []) {
      await admin.from('notifications').insert({
        user_id: p.id,
        organization_id: org.id,
        type: 'ATTENDANCE',
        title: `Holiday Tomorrow: ${tomorrowHoliday.name}`,
        message: `Tomorrow (${tomorrowStr}) is ${tomorrowHoliday.name}. Office will be closed.`,
        is_read: false,
        priority: 'NORMAL',
        action_url: 'attendance',
        reference_id: `holiday_alert_${tomorrowStr}`,
        reference_type: 'HOLIDAY_ALERT',
      });
      holidayAlerts++;
    }
  };

  // One organization's data must never stop the job for the others.
  for (const org of orgs ?? []) {
    try {
      await processOrg(org);
    } catch (e) {
      console.error(`[cron-attendance-reminders] Failed for organization ${org.id}:`, e instanceof Error ? e.message : e);
    }
  }

  console.log(`[cron-attendance-reminders] Done. checkoutReminders=${checkoutReminders} holidayAlerts=${holidayAlerts}`);
  return jsonResponse(200, { success: true, checkoutReminders, holidayAlerts });
});
