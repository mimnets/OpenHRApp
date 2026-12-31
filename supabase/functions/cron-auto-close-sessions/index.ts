// OpenHRApp — Auto Close Sessions Cron
// Schedule: 3-59/5 * * * * (every 5 min, offset to avoid peak traffic)
//
// FROZEN function — mirrors auto_close_sessions from pb_hooks/cron.pb.js exactly.
// Closes attendance rows where check_out IS NULL and the session is:
//   (a) past-date in the org's local timezone → remark: [System: Auto-Closed Past Date]
//   (b) today in org-local time AND org-local time >= autoSessionCloseTime → [System: Max Time Reached]
//
// Rush-hour skip guard: skips orgs during 08:45–09:30 and 17:30–19:00 local time
// for today's sessions (past-date sessions are always eligible).
//
// INVARIANT: does NOT close same-day sessions where time < autoSessionCloseTime.
// Client-side workdaySessionManager owns that path.
//
// Called by pg_cron via net.http_post() with Authorization: Bearer <CRON_SECRET>.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { readObject, readTime, readTimezone } from '../_shared/orgSettings.ts';

const corsHeaders = { 'Access-Control-Allow-Origin': '*' };

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

// Convert a UTC Date to HH:MM string in the given IANA timezone.
function toLocalTimeStr(date: Date, tz: string): string {
  try {
    return date.toLocaleString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false });
  } catch {
    const h = String(date.getUTCHours()).padStart(2, '0');
    const m = String(date.getUTCMinutes()).padStart(2, '0');
    return `${h}:${m}`;
  }
}

// Convert a UTC Date to YYYY-MM-DD string in the given IANA timezone.
function toLocalDateStr(date: Date, tz: string): string {
  try {
    return date.toLocaleString('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    return date.toISOString().slice(0, 10);
  }
}

// How far the local clock of the given IANA timezone is ahead of UTC at this moment, in ms.
function tzOffsetMs(ms: number, tz: string): number {
  return Date.parse(`${new Date(ms).toLocaleString('en-US', { timeZone: tz })} UTC`) - ms;
}

// The moment at which local clocks in the given IANA timezone show this date (YYYY-MM-DD) and time
// (HH:MM or HH:MM:SS), in ms. The offset is worked out twice, for days on which the clocks change.
function localToUtcMs(date: string, time: string, tz: string): number {
  const [hh, mm] = time.split(':');
  const wall = Date.parse(`${date}T${hh.padStart(2, '0')}:${mm.padStart(2, '0')}:00Z`);
  const guess = wall - tzOffsetMs(wall, tz);
  return wall - tzOffsetMs(guess, tz);
}

// Returns true if the local time falls in morning (08:45–09:30) or evening (17:30–19:00) rush.
function inRushHour(localTimeStr: string): boolean {
  const [hStr, mStr] = localTimeStr.split(':');
  const minutes = parseInt(hStr) * 60 + parseInt(mStr);
  return (minutes >= 525 && minutes <= 570) || (minutes >= 1050 && minutes <= 1140);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  // Authenticate — only pg_cron (service role) should call this.
  const cronSecret = Deno.env.get('CRON_SECRET');
  const authHeader = req.headers.get('Authorization');
  if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
    return jsonResponse(401, { success: false, message: 'Unauthorized' });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const admin = createClient(supabaseUrl, serviceKey);

  const now = new Date();
  // The latest date that can be "today" anywhere. Later dates are never closed.
  const latestDate = new Date(now.getTime() + 24 * 3_600_000).toISOString().slice(0, 10);

  const { data: orgs, error: orgErr } = await admin.from('organizations').select('id');
  if (orgErr) {
    console.error('[cron-auto-close] Could not load organizations:', orgErr.message);
    return jsonResponse(500, { success: false, message: 'Could not load organizations' });
  }

  let closed = 0;
  let rushSkipped = 0;

  // Fetch the open sessions (check_out IS NULL, not ABSENT) of one organization, oldest first. The
  // limit applies to each organization, so none can use up the run of the others.
  const processOrg = async (orgId: string) => {
    const { data: openSessions, error: sessErr } = await admin
      .from('attendance')
      .select('id, organization_id, employee_id, employee_name, date, check_in, remarks')
      .eq('organization_id', orgId)
      .is('check_out', null)
      .neq('status', 'ABSENT')
      .lte('date', latestDate)
      .order('date', { ascending: true })
      .limit(500);
    if (sessErr) throw new Error(sessErr.message);
    if (!openSessions?.length) return;

    const { data: cfgRow } = await admin
      .from('settings')
      .select('value')
      .eq('organization_id', orgId)
      .eq('key', 'app_config')
      .maybeSingle();
    const cfg = readObject(cfgRow?.value);
    const timezone = readTimezone(cfg.timezone);
    const orgCloseTime = readTime(cfg.autoSessionCloseTime, '23:59');

    for (const session of openSessions) {
      try {
        await processSession(session, orgId, timezone, orgCloseTime);
      } catch (e) {
        console.error(`[cron-auto-close] Failed for session ${session.id}:`, e instanceof Error ? e.message : e);
      }
    }
  };

  const processSession = async (
    // deno-lint-ignore no-explicit-any
    session: any, orgId: string, timezone: string, orgCloseTime: string,
  ) => {
    // Resolve shift-level autoSessionCloseTime override for this employee.
    let autoCloseTime = orgCloseTime;
    const { data: empRow } = await admin
      .from('profiles')
      .select('shift_id')
      .eq('id', session.employee_id) // holds the profile id
      .eq('organization_id', orgId)
      .maybeSingle();

    if (empRow?.shift_id) {
      const { data: shiftRow } = await admin
        .from('shifts')
        .select('auto_session_close_time')
        .eq('id', empRow.shift_id)
        .maybeSingle();
      if (shiftRow?.auto_session_close_time) autoCloseTime = shiftRow.auto_session_close_time;
    }

    const orgLocalTime = toLocalTimeStr(now, timezone);
    const orgLocalDate = toLocalDateStr(now, timezone);
    const sessionDate = typeof session.date === 'string'
      ? session.date
      : new Date(session.date).toISOString().slice(0, 10);

    const isPastDate = sessionDate < orgLocalDate;
    const isToday = sessionDate === orgLocalDate;

    // Rush-hour guard: skip today's sessions during peak check-in/out windows.
    if (isToday && inRushHour(orgLocalTime)) {
      rushSkipped++;
      return;
    }

    let shouldClose = false;
    let closeRemark = '';

    if (isPastDate) {
      shouldClose = true;
      closeRemark = ' [System: Auto-Closed Past Date]';
    } else if (isToday && orgLocalTime >= autoCloseTime) {
      shouldClose = true;
      closeRemark = ' [System: Max Time Reached]';
    }

    if (!shouldClose) return;

    const existingRemarks = session.remarks || '';
    // The closing time on the day of the session, but never before the check-in.
    const closeMs = localToUtcMs(sessionDate, autoCloseTime, timezone);
    const checkInMs = session.check_in ? Date.parse(session.check_in) : NaN;
    const checkOutTs = new Date(checkInMs > closeMs ? checkInMs : closeMs).toISOString();

    const { error: updateErr } = await admin
      .from('attendance')
      .update({
        check_out: checkOutTs,
        remarks: existingRemarks + closeRemark,
        updated: new Date().toISOString(),
      })
      .eq('id', session.id);

    if (updateErr) {
      console.error(`[cron-auto-close] Failed to close session ${session.id}: ${updateErr.message}`);
      return;
    }

    // Notify employee.
    const { data: empProfile } = await admin
      .from('profiles')
      .select('id')
      .eq('id', session.employee_id) // holds the profile id
      .eq('organization_id', orgId)
      .maybeSingle();

    if (empProfile?.id) {
      await admin.from('notifications').insert({
        user_id: empProfile.id,
        organization_id: orgId,
        type: 'ATTENDANCE',
        title: 'Your session was auto-closed',
        message: isPastDate
          ? `Check-out was missing for ${sessionDate}. Session closed at ${autoCloseTime}.`
          : `Max time reached. Session closed at ${autoCloseTime}.`,
        is_read: false,
        priority: 'NORMAL',
        action_url: 'attendance-logs',
      });
    }

    closed++;
    console.log(`[cron-auto-close] Closed session for ${session.employee_name} (date: ${sessionDate})`);
  };

  // One organization's data must never stop the job for the others.
  for (const org of orgs ?? []) {
    try {
      await processOrg(org.id);
    } catch (e) {
      console.error(`[cron-auto-close] Failed for organization ${org.id}:`, e instanceof Error ? e.message : e);
    }
  }

  console.log(`[cron-auto-close] Done. closed=${closed} rush_skipped=${rushSkipped}`);
  return jsonResponse(200, { success: true, closed, rushSkipped });
});
