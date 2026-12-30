import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

/**
 * A check-in belongs to the employee's local calendar day, and the session of that day stays open.
 * Runs the real hook, attendance service and session manager against a small in-memory table.
 */

const db = vi.hoisted(() => ({ rows: [] as any[], updates: [] as any[] }));

vi.mock('../services/supabase', () => {
  const from = (table: string) => {
    const filters: ((r: any) => boolean)[] = [];
    let values: any = null;
    let inserted: any = null;
    const run = () => {
      if (inserted) return { data: [inserted], error: null };
      const rows = table === 'attendance' ? db.rows.filter(r => filters.every(f => f(r))) : [];
      if (values) rows.forEach(r => { Object.assign(r, values); db.updates.push({ id: r.id, ...values }); });
      return { data: rows, error: null };
    };
    const q: any = {
      select: () => q,
      limit: () => q,
      eq: (c: string, v: unknown) => { filters.push(r => r[c] === v); return q; },
      is: (c: string, v: unknown) => { filters.push(r => (r[c] ?? null) === v); return q; },
      insert: (v: any) => { inserted = { id: `new-${db.rows.length}`, check_out: null, ...v }; db.rows.push(inserted); return q; },
      update: (v: any) => { values = v; return q; },
      single: async () => { const { data } = run(); return { data: data[0] ?? null, error: null }; },
      then: (ok: (v: unknown) => void) => ok(run()),
    };
    return q;
  };
  return { supabase: { from }, isSupabaseConfigured: () => true };
});
vi.mock('../services/organization.service', () => ({ organizationService: { getConfig: async () => ({}) } }));
vi.mock('../services/shift.service', () => ({ shiftService: { resolveShiftForEmployee: async () => null } }));
vi.mock('../context/ToastContext', () => { const showToast = vi.fn(); return { useToast: () => ({ showToast }) }; });
vi.mock('../services/hrService', async () => {
  const { attendanceService } = await import('../services/attendance.service');
  return { hrService: {
    getActiveAttendanceWithReconciliation: attendanceService.getActiveAttendanceWithReconciliation,
    saveAttendance: attendanceService.saveAttendance,
    updateAttendance: attendanceService.updateAttendance,
    getConfig: async () => ({}),
    resolveShiftForEmployee: async () => null,
  } };
});

import { useAttendance } from '../hooks/attendance/useAttendance';
import { workdaySessionManager } from '../services/workday/workdaySessionManager';
import { getDateRangeFromPreset } from '../utils/attendanceUtils';

const realTZ = process.env.TZ;
const LA = 'America/Los_Angeles', SHANGHAI = 'Asia/Shanghai', DHAKA = 'Asia/Dhaka';
const user = { id: 'emp', name: 'Emp' };
const at = (zone: string, utc: string) => { process.env.TZ = zone; vi.setSystemTime(new Date(utc)); };
const open = (date: string, check_in: string | null, id = date) =>
  ({ id, employee_id: 'emp', date, check_in, check_out: null, remarks: 'r', status: 'PRESENT' });
const reconcile = () => workdaySessionManager.reconcileOpenSessions('emp');

async function punch() {
  const { result, unmount } = renderHook(() => useAttendance(user));
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  await act(() => result.current.submitPunch('OFFICE', '', null, ''));
  unmount();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  db.rows = [];
  db.updates = [];
});
afterAll(() => {
  if (realTZ === undefined) delete process.env.TZ; else process.env.TZ = realTZ;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('the time zone of each case takes effect', () => {
  at(LA, '2026-12-30T03:30:00Z');
  expect(new Date().getHours()).toBe(19);
  at(DHAKA, '2026-12-30T03:30:00Z');
  expect(new Date().getHours()).toBe(9);
});

describe('check-in', () => {
  it.each([
    ['Los Angeles, evening', LA, '2026-12-30T03:30:00Z', '2026-12-29'],
    ['Shanghai, early morning', SHANGHAI, '2026-12-29T22:30:00Z', '2026-12-30'],
    ['Dhaka, just after midnight', DHAKA, '2026-12-29T18:30:00Z', '2026-12-30'],
    ['Dhaka, daytime', DHAKA, '2026-12-30T04:00:00Z', '2026-12-30'],
    ['UTC', 'UTC', '2026-12-30T23:30:00Z', '2026-12-30'],
  ])('is stored under the local date and the real time: %s', async (_name, zone, now, date) => {
    at(zone, now);
    await punch();
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0].date).toBe(date);
    expect(new Date(db.rows[0].check_in).getTime()).toBe(new Date(now).getTime());
  });
});

describe('open session', () => {
  it('of this morning can be checked out in the evening in Los Angeles', async () => {
    at(LA, '2026-12-30T03:30:00Z');
    db.rows = [open('2026-12-29', '2026-12-29T17:00:00Z')];
    await punch();
    expect(db.rows).toHaveLength(1);
    expect(db.updates).toEqual([expect.objectContaining({ check_out: '2026-12-30T03:30:00.000Z' })]);
    expect(db.updates[0].remarks).not.toContain('System');
  });
  it('from 06:30 is still active at 08:30 in Shanghai', async () => {
    at(SHANGHAI, '2026-12-29T22:30:00Z');
    await punch();
    at(SHANGHAI, '2026-12-30T00:30:00Z');
    expect((await reconcile()).active?.date).toBe('2026-12-30');
    expect(db.updates).toEqual([]);
  });
  it('of a night shift is active after midnight, also on the check-in screen', async () => {
    at(DHAKA, '2026-12-29T20:00:00Z'); // 02:00 on the 30th
    db.rows = [open('2026-12-29', '2026-12-29T16:00:00Z')];
    const { result, unmount } = renderHook(() => useAttendance(user));
    await waitFor(() => expect(result.current.activeRecord?.date).toBe('2026-12-29'));
    expect(db.updates).toEqual([]);
    unmount();
  });
  it('of today wins over a recent one from yesterday, in any order', async () => {
    at(DHAKA, '2026-12-30T02:00:00Z');
    const a = open('2026-12-29', '2026-12-29T14:00:00Z'), b = open('2026-12-30', '2026-12-30T01:00:00Z');
    for (const rows of [[a, b], [b, a]]) {
      db.rows = rows;
      expect((await reconcile()).active?.id).toBe('2026-12-30');
    }
  });
  it.each([['16 hours old', '2026-12-29T10:00:00Z'], ['without a check-in time', null]])(
    'from yesterday, %s, is closed with the client remark', async (_name, checkIn) => {
      at(DHAKA, '2026-12-30T02:00:00Z');
      db.rows = [open('2026-12-29', checkIn)];
      const { active, closedPast } = await reconcile();
      expect(active).toBeUndefined();
      expect(closedPast).toHaveLength(1);
      expect(db.updates).toEqual([{ id: '2026-12-29', check_out: '2026-12-29T17:59:00.000Z',
        remarks: 'r [System: Auto-closed — no check-out recorded]' }]);
    });
  it.each([LA, 'UTC', DHAKA])('two days old is closed, a future one is left alone: %s', async zone => {
    at(zone, '2026-12-30T12:00:00Z');
    db.rows = [open('2026-12-28', '2026-12-30T11:00:00Z'), open('2027-01-02', '2026-12-30T11:00:00Z')];
    const { active, closedPast } = await reconcile();
    expect(active).toBeUndefined();
    expect(closedPast.map(r => r.date)).toEqual(['2026-12-28']);
    expect(db.rows[1].check_out).toBeNull();
  });
});

it('"This month" starts on the first day in Asia', () => {
  at(DHAKA, '2026-12-30T04:00:00Z');
  expect(getDateRangeFromPreset('THIS_MONTH').startDate).toBe('2026-12-01');
});
