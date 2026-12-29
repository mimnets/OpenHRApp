// OpenHRApp — Demo Reset Cron Edge Function
// Runs daily at midnight UTC via pg_cron → net.http_post()
// Wipes and re-seeds the demo organization with fresh sample data.
//
// Deno runtime (Supabase Edge Functions)

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

// ── Helpers ──────────────────────────────────────────────────────────────────

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function daysAgo(days: number): string {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString();
}

// A time of day in the demo's own time zone (see app_config below), as a timestamp.
const DEMO_TIMEZONE = 'America/New_York';
function demoTime(date: string, minuteOfDay: number): string {
  const utc = new Date(`${date}T00:00:00Z`).getTime() + minuteOfDay * 60_000;
  const local = new Date(new Date(utc).toLocaleString('en-US', { timeZone: DEMO_TIMEZONE }) + ' UTC').getTime();
  return new Date(utc + (utc - local)).toISOString();
}

// ── Demo user definitions ────────────────────────────────────────────────────

const DEMO_USERS = [
  {
    email: 'demo-admin@openhrapp.com',
    name: 'Alex Morgan',
    role: 'ADMIN',
    employeeId: 'DEMO-001',
    department: 'Management',
    designation: 'HR Director',
  },
  {
    email: 'demo-manager@openhrapp.com',
    name: 'Jordan Chen',
    role: 'MANAGER',
    employeeId: 'DEMO-002',
    department: 'Engineering',
    designation: 'Engineering Manager',
  },
  {
    email: 'demo-employee@openhrapp.com',
    name: 'Taylor Reed',
    role: 'EMPLOYEE',
    employeeId: 'DEMO-003',
    department: 'Marketing',
    designation: 'Marketing Specialist',
  },
];

// ── Main handler ─────────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  // ── Auth: CRON_SECRET required ─────────────────────────────────────────────
  const cronSecret = Deno.env.get('CRON_SECRET');
  if (!cronSecret) {
    console.error('[demo-reset] CRON_SECRET env var is not configured');
    return jsonResponse(500, { error: 'Server configuration error' });
  }

  const authHeader = req.headers.get('Authorization');
  if (!authHeader || authHeader !== `Bearer ${cronSecret}`) {
    return jsonResponse(401, { error: 'Unauthorized' });
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
  );

  const demoPassword = Deno.env.get('DEMO_USER_PASSWORD');
  if (!demoPassword) {
    console.error('[demo-reset] DEMO_USER_PASSWORD env var is not configured');
    return jsonResponse(500, { error: 'DEMO_USER_PASSWORD not configured' });
  }

  try {
    // ── Step 1: Find or create the demo organization ─────────────────────────
    let { data: demoOrg } = await supabase
      .from('organizations')
      .select('id')
      .eq('is_demo', true)
      .maybeSingle();

    if (!demoOrg) {
      console.log('[demo-reset] Demo org not found — creating...');
      const { data: newOrg, error: orgErr } = await supabase
        .from('organizations')
        .insert({
          name: 'Demo Corp',
          country: 'US',
          subscription_status: 'ACTIVE',
          is_demo: true,
        })
        .select('id')
        .single();

      if (orgErr || !newOrg) {
        throw new Error(`Failed to create demo org: ${orgErr?.message}`);
      }
      demoOrg = newOrg;
      console.log(`[demo-reset] Created demo org: ${demoOrg.id}`);
    }

    const orgId = demoOrg.id;
    console.log(`[demo-reset] Demo org ID: ${orgId}`);

    // ── Step 2: Ensure demo users exist ──────────────────────────────────────
    for (const def of DEMO_USERS) {
      // Check profiles first (cheaper than listUsers). The profile only suggests the account; its
      // sign-in address decides, so that no other account is ever moved into the demo.
      const { data: candidates, error: findErr } = await supabase
        .from('profiles')
        .select('id')
        .eq('email', def.email);
      if (findErr) throw new Error(`Could not look up ${def.email}: ${findErr.message}`);

      let existingId: string | null = null;
      for (const candidate of candidates ?? []) {
        const { data: login } = await supabase.auth.admin.getUserById(candidate.id);
        if (login?.user?.email?.toLowerCase() === def.email) existingId = candidate.id;
        else console.error(`[demo-reset] Profile ${candidate.id} has a demo address but another login — skipped`);
      }

      if (existingId) {
        // Visitors share these accounts and can change the password.
        const { error: loginErr } = await supabase.auth.admin.updateUserById(existingId, {
          password: demoPassword,
          email_confirm: true,
          user_metadata: { name: def.name },
        });
        if (loginErr) console.error(`[demo-reset] Failed to restore the login of ${def.email}: ${loginErr.message}`);

        await supabase.storage.from('avatars').remove([`${existingId}/avatar.webp`]);

        // Setting INACTIVE ends every open session (migration 0057). The update below sets
        // ACTIVE again, which lifts the login ban.
        const { error: sessionErr } = await supabase
          .from('profiles').update({ status: 'INACTIVE' }).eq('id', existingId);
        if (sessionErr) console.error(`[demo-reset] Failed to end sessions of ${def.email}: ${sessionErr.message}`);

        // Restore everything a visitor can edit
        const { error: restoreErr } = await supabase
          .from('profiles')
          .update({
            organization_id: orgId,
            role: def.role,
            name: def.name,
            employee_id: def.employeeId,
            department: def.department,
            designation: def.designation,
            status: 'ACTIVE',
            verified: true,
            avatar: null,
            mobile: null,
            emergency_contact: null,
            location: null,
            salary: null,
          })
          .eq('id', existingId);
        if (restoreErr) console.error(`[demo-reset] Failed to restore ${def.email}: ${restoreErr.message}`);
        else console.log(`[demo-reset] Updated existing user: ${def.email}`);
        continue;
      }

      // Create new auth user
      const { data: authData, error: authErr } = await supabase.auth.admin.createUser({
        email: def.email,
        password: demoPassword,
        email_confirm: true,
        user_metadata: { name: def.name },
      });

      if (authErr) {
        console.error(`[demo-reset] Failed to create auth user ${def.email}: ${authErr.message}`);
        continue;
      }

      const userId = authData.user.id;

      // Create profile
      const { error: profileErr } = await supabase.from('profiles').upsert({
        id: userId,
        organization_id: orgId,
        name: def.name,
        email: def.email,
        role: def.role,
        employee_id: def.employeeId,
        department: def.department,
        designation: def.designation,
        verified: true,
      });

      if (profileErr) {
        console.error(`[demo-reset] Profile creation failed for ${def.email}: ${profileErr.message}`);
      } else {
        console.log(`[demo-reset] Created demo user: ${def.email} (${userId})`);
      }
    }

    // ── Step 2b: Restore the organization itself ─────────────────────────────
    const { data: logos } = await supabase.storage.from('org-logos').list(orgId);
    if (logos?.length) {
      await supabase.storage.from('org-logos').remove(logos.map((f: { name: string }) => `${orgId}/${f.name}`));
    }
    const { error: orgRestoreErr } = await supabase
      .from('organizations')
      .update({ name: 'Demo Corp', country: 'US', address: null, logo: null, show_on_landing: false })
      .eq('id', orgId);
    if (orgRestoreErr) console.error(`[demo-reset] Failed to restore the organization: ${orgRestoreErr.message}`);

    // Settings that are not seeded in step 8 go back to the app defaults.
    const { error: extraErr } = await supabase
      .from('settings')
      .delete()
      .eq('organization_id', orgId)
      .not('key', 'in', '(app_config,departments,designations,leave_policy,holidays,onboarding_status)');
    if (extraErr) console.error(`[demo-reset] Failed to remove extra settings: ${extraErr.message}`);

    // ── Step 2c: Delete visitors' check-in photos ────────────────────────────
    // Paths come from the record ids. The selfie column is written by the browser. The audit log
    // also lists check-ins that earlier resets deleted without their photos, so it is cleared
    // (step 12) only when this step succeeded.
    let photosDeleted = true;
    const deletePhotos = async (ids: string[]) => {
      if (ids.length === 0) return;
      const { error } = await supabase.storage
        .from('selfies')
        .remove([...new Set(ids)].map((id) => `${id}/selfie.webp`));
      if (error) {
        photosDeleted = false;
        console.error(`[demo-reset] Failed to delete photos: ${error.message}`);
      }
    };
    for (let from = 0; ; from += 500) {
      const { data: records, error } = await supabase
        .from('attendance')
        .select('id')
        .eq('organization_id', orgId)
        .order('id')
        .range(from, from + 499);
      if (error) {
        photosDeleted = false;
        console.error(`[demo-reset] Failed to list check-ins: ${error.message}`);
        break;
      }
      await deletePhotos((records ?? []).map((r: { id: string }) => r.id));
      if (!records || records.length < 500) break;
    }
    for (let from = 0; ; from += 500) {
      const { data: entries, error } = await supabase
        .from('audit_logs')
        .select('record_id')
        .eq('organization_id', orgId)
        .eq('table_name', 'attendance')
        .order('id')
        .range(from, from + 499);
      if (error) {
        photosDeleted = false;
        console.error(`[demo-reset] Failed to list old check-ins: ${error.message}`);
        break;
      }
      await deletePhotos((entries ?? []).map((r: { record_id: string }) => r.record_id));
      if (!entries || entries.length < 500) break;
    }

    // ── Step 3: Wipe existing demo data (FK-safe order) ──────────────────────
    const tables = [
      'performance_reviews',
      'review_cycles',
      'notifications',
      'announcements',
      'leaves',
      'attendance',
    ];

    for (const table of tables) {
      const { error } = await supabase
        .from(table)
        .delete()
        .eq('organization_id', orgId);
      if (error) {
        console.error(`[demo-reset] Failed to wipe ${table}: ${error.message}`);
      } else {
        console.log(`[demo-reset] Wiped ${table}`);
      }
    }

    // ── Step 4: Get demo user IDs for data seeding ───────────────────────────
    const { data: profiles } = await supabase
      .from('profiles')
      .select('id, name, role')
      .eq('organization_id', orgId);

    if (!profiles || profiles.length === 0) {
      throw new Error('Demo profiles not found after creation step');
    }

    const adminProfile = profiles.find(p => p.role === 'ADMIN') || profiles[0];

    // ── Step 5: Re-seed leave requests ───────────────────────────────────────
    // Offsets in days from today, moved to the next weekday where needed.
    const isWeekend = (day: Date) => day.getUTCDay() === 0 || day.getUTCDay() === 6;
    const leavePlan = [
      { offset: -24, days: 2, type: 'ANNUAL', reason: 'Family event', status: 'APPROVED' },
      { offset: -13, days: 1, type: 'SICK', reason: 'Medical appointment', status: 'APPROVED' },
      { offset: -6, days: 1, type: 'CASUAL', reason: 'Personal errand', status: 'REJECTED' },
      { offset: 7, days: 2, type: 'ANNUAL', reason: 'Vacation', status: 'PENDING' },
    ];
    const managerProfile = profiles.find(p => p.role === 'MANAGER');
    const leaveRows: Record<string, unknown>[] = [];
    const daysOff = new Set<string>(); // "<profile id> <date>" of approved leave

    for (const profile of profiles) {
      const managerId = profile.role === 'EMPLOYEE' ? managerProfile?.id ?? null : null;
      for (const plan of leavePlan) {
        let ago = -plan.offset;
        const dates = () => Array.from({ length: plan.days }, (_, i) => daysAgo(ago - i));
        while (dates().some(d => isWeekend(new Date(d)))) ago--;
        const ymd = dates().map(d => d.split('T')[0]);
        const applied = plan.status === 'PENDING' ? daysAgo(1) : daysAgo(ago + 5);
        const decided = plan.status === 'PENDING' ? null : daysAgo(ago + 4);
        if (plan.status === 'APPROVED') ymd.forEach(d => daysOff.add(`${profile.id} ${d}`));

        leaveRows.push({
          organization_id: orgId,
          employee_id: profile.id,
          employee_name: profile.name,
          line_manager_id: managerId,
          applied_date: applied.split('T')[0],
          start_date: ymd[0],
          end_date: ymd[ymd.length - 1],
          total_days: plan.days,
          type: plan.type,
          reason: plan.reason,
          status: plan.status !== 'PENDING' ? plan.status : managerId ? 'PENDING_MANAGER' : 'PENDING_HR',
          decided_by: decided && adminProfile.id,
          decided_by_name: decided && adminProfile.name,
          decided_at: decided,
          created: applied,
          updated: decided ?? applied,
        });
      }
    }

    const { error: leaveErr } = await supabase.from('leaves').insert(leaveRows);
    if (leaveErr) {
      console.error(`[demo-reset] Leave seed failed: ${leaveErr.message}`);
    } else {
      console.log(`[demo-reset] Inserted ${leaveRows.length} leave requests`);
    }

    // ── Step 6: Re-seed attendance (last 30 days) ────────────────────────────
    // Today stays empty, so that visitors can check in themselves.
    const attendanceRows: Record<string, unknown>[] = [];
    const minutes = (from: number, spread: number) => from + Math.floor(Math.random() * spread);

    for (const profile of profiles) {
      for (let days = 30; days >= 1; days--) {
        const day = daysAgo(days);
        const date = day.split('T')[0];
        if (isWeekend(new Date(day)) || daysOff.has(`${profile.id} ${date}`)) continue;

        const roll = Math.random(); // 80% present, 10% late, 10% absent
        const status = roll < 0.8 ? 'PRESENT' : roll < 0.9 ? 'LATE' : 'ABSENT';
        const absent = status === 'ABSENT';
        const checkIn = absent ? null : demoTime(date, status === 'LATE' ? minutes(9 * 60 + 20, 40) : minutes(8 * 60 + 30, 30));
        const checkOut = absent ? null : demoTime(date, minutes(18 * 60, 45));

        attendanceRows.push({
          organization_id: orgId,
          employee_id: profile.id,
          employee_name: profile.name,
          date,
          check_in: checkIn,
          check_out: checkOut,
          status,
          duty_type: absent ? null : 'OFFICE',
          location: absent ? 'N/A' : 'Demo Corp Office',
          remarks: status === 'LATE' ? 'Traffic delay' : absent ? 'No punch recorded' : '',
          created: checkIn ?? day,
          updated: checkOut ?? day,
        });
      }
    }

    const { error: attErr } = await supabase.from('attendance').insert(attendanceRows);
    if (attErr) {
      console.error(`[demo-reset] Attendance seed failed: ${attErr.message}`);
    } else {
      console.log(`[demo-reset] Inserted ${attendanceRows.length} attendance records`);
    }

    // ── Step 7: Re-seed announcements ────────────────────────────────────────
    const announcementRows = [
      {
        organization_id: orgId,
        author_id: adminProfile.id,
        title: 'Welcome to Demo Corp! 👋',
        content: 'Welcome to the OpenHRApp live demo! Explore the dashboard, check out attendance records, leave management, and employee directory. Everything you see here resets daily at midnight UTC — so feel free to experiment!',
        priority: 'NORMAL',
        created: daysAgo(2),
        updated: daysAgo(2),
      },
      {
        organization_id: orgId,
        author_id: adminProfile.id,
        title: 'Office closed for upcoming holiday',
        content: 'Please note that the office will be closed on July 4th for Independence Day. Regular operations resume on July 5th. Plan your leave accordingly.',
        priority: 'HIGH',
        created: daysAgo(7),
        updated: daysAgo(7),
      },
    ];

    const { error: annErr } = await supabase.from('announcements').insert(announcementRows);
    if (annErr) {
      console.error(`[demo-reset] Announcements seed failed: ${annErr.message}`);
    } else {
      console.log(`[demo-reset] Inserted ${announcementRows.length} announcements`);
    }

    // ── Step 8: Ensure settings rows exist ────────────────────────────────────
    const settingsRows = [
      {
        organization_id: orgId,
        key: 'app_config',
        value: JSON.stringify({
          companyName: 'Demo Corp',
          currency: 'USD',
          timezone: DEMO_TIMEZONE,
          dateFormat: 'MM/DD/YYYY',
          workingDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
          officeStartTime: '09:00',
          officeEndTime: '18:00',
          lateGracePeriod: 15,
          earlyOutGracePeriod: 15,
          earliestCheckIn: '06:00',
          autoSessionCloseTime: '23:59',
          autoAbsentEnabled: true,
          autoAbsentTime: '23:55',
        }),
      },
      {
        organization_id: orgId,
        key: 'departments',
        value: JSON.stringify(['Engineering', 'HR', 'Sales', 'Marketing', 'Operations', 'Finance', 'Management']),
      },
      {
        organization_id: orgId,
        key: 'designations',
        value: JSON.stringify(['Manager', 'Lead', 'Senior', 'Associate', 'Junior', 'Intern', 'Director', 'Specialist']),
      },
      {
        organization_id: orgId,
        key: 'leave_policy',
        value: JSON.stringify({ defaults: { ANNUAL: 15, CASUAL: 10, SICK: 14 }, overrides: {} }),
      },
      {
        organization_id: orgId,
        key: 'holidays',
        value: JSON.stringify([
          { id: 'us-h1', date: '2026-01-01', name: "New Year's Day", isGovernment: true, type: 'NATIONAL' },
          { id: 'us-h2', date: '2026-01-19', name: 'Martin Luther King Jr. Day', isGovernment: true, type: 'NATIONAL' },
          { id: 'us-h3', date: '2026-02-16', name: "Presidents' Day", isGovernment: true, type: 'NATIONAL' },
          { id: 'us-h4', date: '2026-05-25', name: 'Memorial Day', isGovernment: true, type: 'NATIONAL' },
          { id: 'us-h5', date: '2026-06-19', name: 'Juneteenth', isGovernment: true, type: 'NATIONAL' },
          { id: 'us-h6', date: '2026-07-04', name: 'Independence Day', isGovernment: true, type: 'NATIONAL' },
          { id: 'us-h7', date: '2026-09-07', name: 'Labor Day', isGovernment: true, type: 'NATIONAL' },
          { id: 'us-h8', date: '2026-10-12', name: 'Columbus Day', isGovernment: true, type: 'NATIONAL' },
          { id: 'us-h9', date: '2026-11-11', name: 'Veterans Day', isGovernment: true, type: 'NATIONAL' },
          { id: 'us-h10', date: '2026-11-26', name: 'Thanksgiving Day', isGovernment: true, type: 'NATIONAL' },
          { id: 'us-h11', date: '2026-12-25', name: 'Christmas Day', isGovernment: true, type: 'FESTIVAL' },
        ]),
      },
    ];

    for (const row of settingsRows) {
      const { error: settingsErr } = await supabase
        .from('settings')
        .upsert(row, { onConflict: 'organization_id, key' });

      if (settingsErr) {
        console.error(`[demo-reset] Settings ${row.key} upsert failed: ${settingsErr.message}`);
      } else {
        console.log(`[demo-reset] Ensured settings row: ${row.key}`);
      }
    }

    // ── Step 9: Re-seed teams ─────────────────────────────────────────────────
    // The old rows go only after the new ones exist, so a failed seed leaves the demo usable.
    const { data: newTeams, error: teamErr } = await supabase
      .from('teams')
      .insert([
        { organization_id: orgId, name: 'Engineering', department: 'Engineering' },
        { organization_id: orgId, name: 'Marketing', department: 'Marketing' },
      ])
      .select('id, name');
    if (teamErr || !newTeams) {
      console.error(`[demo-reset] Teams seed failed: ${teamErr?.message}`);
    } else {
      const { error: oldTeamErr } = await supabase
        .from('teams')
        .delete()
        .eq('organization_id', orgId)
        .not('id', 'in', `(${newTeams.map((t: { id: string }) => t.id).join(',')})`);
      if (oldTeamErr) console.error(`[demo-reset] Failed to remove old teams: ${oldTeamErr.message}`);

      for (const [role, team] of [['MANAGER', 'Engineering'], ['EMPLOYEE', 'Marketing']]) {
        const member = profiles.find(p => p.role === role);
        const teamId = newTeams.find((t: { name: string }) => t.name === team)?.id;
        if (member && teamId) await supabase.from('profiles').update({ team_id: teamId }).eq('id', member.id);
      }
    }

    // ── Step 10: Re-seed the default shift ────────────────────────────────────
    const { data: newShift, error: shiftErr } = await supabase
      .from('shifts')
      .insert({
        organization_id: orgId,
        name: 'Default Shift',
        start_time: '09:00',
        end_time: '18:00',
        working_days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
        is_default: true,
      })
      .select('id')
      .single();
    if (shiftErr || !newShift) {
      console.error(`[demo-reset] Shift seed failed: ${shiftErr?.message}`);
    } else {
      const { error: oldShiftErr } = await supabase
        .from('shifts')
        .delete()
        .eq('organization_id', orgId)
        .neq('id', newShift.id);
      if (oldShiftErr) console.error(`[demo-reset] Failed to remove old shifts: ${oldShiftErr.message}`);
    }

    // ── Step 11: Update reset timestamp ──────────────────────────────────────
    await supabase
      .from('organizations')
      .update({ demo_reset_at: new Date().toISOString() })
      .eq('id', orgId);

    // ── Step 12: Clear the audit log ─────────────────────────────────────────
    // Last, because every step above is audited too, and deleted check-ins are kept there with
    // their location.
    if (!photosDeleted) {
      throw new Error('Old check-in photos could not all be deleted, so the audit log was kept');
    }
    const { error: auditErr } = await supabase
      .from('audit_logs')
      .delete()
      .eq('organization_id', orgId);
    if (auditErr) throw new Error(`Failed to clear the audit log: ${auditErr.message}`);

    console.log('[demo-reset] ✅ Demo reset complete');
    return jsonResponse(200, {
      success: true,
      message: 'Demo data reset complete',
      orgId,
      stats: {
        attendance: attendanceRows.length,
        leaves: leaveRows.length,
        announcements: announcementRows.length,
        users: profiles.length,
      },
    });
  } catch (err) {
    console.error('[demo-reset] Unhandled error:', err);
    return jsonResponse(500, { error: 'Internal Server Error: ' + (err as Error).message });
  }
});
