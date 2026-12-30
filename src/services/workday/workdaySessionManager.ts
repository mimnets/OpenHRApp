/**
 * Workday Session Manager — client-side attendance session lifecycle.
 *
 * FROZEN MODULE — see Others/CLAUDE.md "Frozen Modules — Change-Control".
 *
 * Responsibilities:
 *   - Given an employee id, fetch their open sessions.
 *   - For any session BEFORE today with no check_out, close it as a
 *     client-side fallback with a clear "Auto-closed by system" remark.
 *     Uses the employee's shift autoSessionCloseTime, falling back to the
 *     org app-config, then to "23:59".
 *   - Return the active session: today's, or else yesterday's while its check-in is
 *     less than 16 hours old (a night shift that runs past midnight).
 *
 * Why client-side fallback:
 *   The server cron (cron.pb.js#auto_close_sessions) is authoritative. If it
 *   runs, this module finds nothing to close and is a no-op. If the cron is
 *   not deployed or has been disabled (which has happened historically), the
 *   client-side fallback ensures a forgotten check-out is still closed the
 *   next time the employee opens the app — instead of showing as "active"
 *   for days.
 *
 * Design invariants (do not break):
 *   - NEVER mutate today's session from here. Same-day max-time close is
 *     owned by the server cron, and client-side closure would race it.
 *   - Only close sessions older than the current local date (YYYY-MM-DD), taken from
 *     the device like the date of a check-in, never from UTC.
 *   - Always append a distinct remark so audit trails can distinguish a
 *     client fallback from a server cron close or a manual user close.
 */

import { Attendance } from '../../types';
import { supabase, isSupabaseConfigured } from '../supabase';
import { apiClient } from '../api.client';
import { organizationService } from '../organization.service';
import { shiftService } from '../shift.service';
import { ReconcileResult } from './workdaySessionManager.types';
import { localYMD } from '../../utils/localDate';

const CLIENT_CLOSE_REMARK = ' [System: Auto-closed — no check-out recorded]';
const FALLBACK_CLOSE_TIME = '23:59';
const NIGHT_SHIFT_MS = 16 * 60 * 60 * 1000;

/** Internal mapper — kept local on purpose so this module owns its contract. */
function mapAttendance(r: any): Attendance {
  return {
    id: r.id.toString().trim(),
    employeeId: r.employee_id ? r.employee_id.toString().trim() : '',
    employeeName: r.employee_name,
    date: r.date,
    checkIn: r.check_in,
    checkOut: r.check_out || '',
    status: r.status as any,
    location: {
      lat: Number(r.latitude) || 0,
      lng: Number(r.longitude) || 0,
      address: r.location || 'Unknown',
    },
    // selfie stores the storage path; signed URLs resolved by the caller
    // (private bucket — same convention as attendance.service.ts).
    selfie: r.selfie || undefined,
    remarks: r.remarks || '',
    dutyType: r.duty_type as any,
    organizationId: r.organization_id,
  };
}

/** Yesterday's session that may still be running, because the check-in is recent. */
function isRunningNightShift(rec: any): boolean {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  return rec.date === localYMD(yesterday)
    && !!rec.check_in
    && Date.now() - new Date(rec.check_in).getTime() < NIGHT_SHIFT_MS;
}

/**
 * Resolve the auto-close time this employee's session should be stamped with.
 * Priority: employee shift > org app-config > hardcoded fallback.
 */
async function resolveCloseTime(employeeId: string, date: string): Promise<string> {
  try {
    if (isSupabaseConfigured()) {
      let shiftId: string | undefined;
      try {
        const { data: empRow } = await supabase
          .from('profiles')
          .select('shift_id')
          .eq('id', employeeId.trim())
          .single();
        shiftId = empRow?.shift_id || undefined;
      } catch { /* employee record not accessible; fall through */ }

      const shift = await shiftService.resolveShiftForEmployee(employeeId, shiftId, date);
      if (shift?.autoSessionCloseTime) return shift.autoSessionCloseTime;
    }
  } catch { /* shift resolution failed; fall through to org config */ }

  try {
    const config = await organizationService.getConfig();
    if (config?.autoSessionCloseTime) return config.autoSessionCloseTime;
  } catch { /* no config; fall through */ }

  return FALLBACK_CLOSE_TIME;
}

export const workdaySessionManager = {
  /**
   * Return today's active session and close any past-date open sessions.
   * This is the public API the attendance service delegates to.
   */
  async reconcileOpenSessions(employeeId: string): Promise<ReconcileResult> {
    const empty: ReconcileResult = { active: undefined, closedPast: [] };
    if (!isSupabaseConfigured()) return empty;

    const today = localYMD();

    let openRecords: any[];
    try {
      const { data, error } = await supabase
        .from('attendance')
        .select('*')
        .eq('employee_id', employeeId.trim())
        .is('check_out', null)
        .limit(50);
      if (error) throw error;
      openRecords = data ?? [];
    } catch (e: any) {
      console.error('[WorkdaySessionManager] Failed to fetch open sessions:', e?.message || e);
      return empty;
    }

    let active: Attendance | undefined;
    const closedPast: Attendance[] = [];

    for (const rec of openRecords) {
      const date = rec.date as string;
      if (date === today) {
        // Today's open session → return as active, never close here.
        active = mapAttendance(rec);
        continue;
      }
      if (date > today) {
        // Future-dated open record (unexpected). Leave it alone and log.
        console.warn('[WorkdaySessionManager] Future-dated open session ignored:', rec.id);
        continue;
      }
      if (isRunningNightShift(rec)) {
        // Today's session wins, whatever the order of the records.
        active ??= mapAttendance(rec);
        continue;
      }

      // Past-date open session → close it as a client-side fallback.
      try {
        const closeTime = await resolveCloseTime(employeeId, date);
        // attendance.check_out is timestamptz — combine the row's date with
        // HH:mm[:ss] to a full ISO timestamp or Postgres rejects the update.
        // Postgres `time` columns serialize as "HH:MM:SS"; HH:mm fallback also
        // supported. Build a Date in local TZ then serialize to UTC ISO.
        const parts = String(closeTime).split(':');
        const h = (parts[0] || '0').padStart(2, '0');
        const m = (parts[1] || '0').padStart(2, '0');
        const s = (parts[2] || '00').padStart(2, '0');
        const local = new Date(`${date}T${h}:${m}:${s}`);
        if (isNaN(local.getTime())) {
          throw new Error(`Invalid close time computed: date=${date} closeTime=${closeTime}`);
        }
        const closeIso = local.toISOString();
        const existingRemarks = (rec.remarks as string) || '';
        const { data: updated, error: closeErr } = await supabase
          .from('attendance')
          .update({ check_out: closeIso, remarks: existingRemarks + CLIENT_CLOSE_REMARK })
          .eq('id', rec.id)
          .select()
          .single();
        if (closeErr) throw closeErr;
        closedPast.push(mapAttendance(updated));
        console.log(
          `[WorkdaySessionManager] Client-closed past session ${rec.id} (date: ${date}, close: ${closeTime})`
        );
      } catch (e: any) {
        // Do not abort on one failure — continue reconciling the rest.
        console.error(
          `[WorkdaySessionManager] Failed to close past session ${rec.id}:`,
          e?.message || e
        );
      }
    }

    if (closedPast.length > 0) {
      // Invalidate any consumer caches and notify subscribers so the UI
      // refreshes lists/dashboards.
      apiClient.notify();
    }

    // Resolve signed URLs for any selfies on the records we are returning.
    // selfies bucket is private — public URLs would return 403.
    const toSign: Attendance[] = [];
    if (active?.selfie) toSign.push(active);
    for (const r of closedPast) if (r.selfie) toSign.push(r);
    if (toSign.length > 0) {
      try {
        const paths = toSign.map(r => r.selfie as string);
        const { data: signed } = await supabase.storage
          .from('selfies')
          .createSignedUrls(paths, 3600);
        if (signed) {
          const urlMap = new Map(signed.map(s => [s.path, s.signedUrl]));
          toSign.forEach(r => {
            if (r.selfie) r.selfie = urlMap.get(r.selfie) ?? r.selfie;
          });
        }
      } catch (e: any) {
        console.warn('[WorkdaySessionManager] Selfie sign failed:', e?.message || e);
      }
    }

    return { active, closedPast };
  },
};
