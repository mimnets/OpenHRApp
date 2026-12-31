import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

/**
 * Runs the real scheduled jobs and the public ad function against a small in-memory database.
 * One organization's own settings or records must never affect another organization.
 */

type Row = Record<string, any>;

const db = vi.hoisted(() => ({ tables: {} as Record<string, any[]>, removed: [] as string[], broken: '', storageError: '', resendKey: '', n: 0 }));

vi.mock('https://esm.sh/@supabase/supabase-js@2', () => {
  const from = (table: string) => {
    db.tables[table] ??= [];
    const filters: ((r: Row) => boolean)[] = [];
    let sort: ((a: Row, b: Row) => number) | null = null;
    let page: [number, number] | null = null;
    let values: Row | null = null;
    const keep = (fn: (r: Row) => boolean) => { filters.push(fn); return q; };
    const run = () => {
      if (db.broken === table) return { data: null, error: { message: 'down' } };
      let rows = db.tables[table].filter(r => filters.every(fn => fn(r)));
      if (sort) rows.sort(sort);
      if (page) rows = rows.slice(page[0], page[1]);
      if (values) rows.forEach(r => Object.assign(r, values));
      return { data: rows, error: null };
    };
    const q: any = {
      select: () => q,
      eq: (c: string, v: unknown) => keep(r => r[c] === v),
      neq: (c: string, v: unknown) => keep(r => r[c] !== v),
      is: (c: string, v: unknown) => keep(r => (r[c] ?? null) === v),
      in: (c: string, v: unknown[]) => keep(r => v.includes(r[c])),
      lt: (c: string, v: string) => keep(r => r[c] != null && r[c] < v),
      lte: (c: string, v: string) => keep(r => r[c] != null && r[c] <= v),
      gte: (c: string, v: string) => keep(r => r[c] >= v),
      not: (c: string, op: string, v: string) =>
        keep(r => (op === 'is' ? r[c] != null : !v.includes(`"${r[c]}"`))),
      order: (c: string, o: { ascending: boolean }) => {
        sort = (a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0) * (o.ascending ? 1 : -1);
        return q;
      },
      limit: (n: number) => { page = [0, n]; return q; },
      range: (a: number, b: number) => { page = [a, b + 1]; return q; },
      update: (v: Row) => { values = v; return q; },
      insert: async (v: Row) => { db.tables[table].push({ id: `new-${++db.n}`, ...v }); return { error: null }; },
      // Like PostgREST: more than one row is an error without data.
      maybeSingle: async () => {
        const { data, error } = run();
        if (error || data!.length > 1) return { data: null, error: error ?? { message: 'multiple rows' } };
        return { data: data![0] ?? null, error: null };
      },
      then: (ok: (v: unknown) => void) => ok(run()),
    };
    return q;
  };
  return {
    createClient: () => ({
      from,
      auth: { admin: {
        listUsers: async () => ({ data: { users: [] } }), // only one page of all accounts, so never enough
        getUserById: async (id: string) => ({ data: { user: { id, email: `${id}@example.test` } }, error: null }),
      } },
      storage: { from: () => ({ remove: async (paths: string[]) => { if (db.storageError) return { data: null, error: { message: db.storageError } }; db.removed.push(...paths); return { data: paths.map(() => ({})), error: null }; } }) },
    }),
  };
});

async function run(name: string, path = '', method = 'POST'): Promise<Response> {
  let handler: ((req: Request) => Promise<Response>) | undefined;
  vi.stubGlobal('Deno', { env: { get: (k: string) => (k === 'RESEND_API_KEY' ? db.resendKey : 's') }, serve: (h: typeof handler) => { handler = h; } });
  vi.resetModules();
  await import(`../../supabase/functions/${name}/index.ts`);
  return handler!(new Request(`http://test/${path}`, { method, headers: { Authorization: 'Bearer s' } }));
}

const setting = (organization_id: string | null, key: string, value: unknown): Row =>
  ({ id: `${organization_id}-${key}`, organization_id, key, value: typeof value === 'string' ? value : JSON.stringify(value) });
const config = { autoAbsentEnabled: true, autoAbsentTime: '23:55', dailyReportEnabled: true, timezone: 'UTC',
  workingDays: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'] };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-29T23:55:00Z') });
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  Object.assign(db, { removed: [], broken: '', storageError: '', resendKey: '', n: 0 });
  db.tables = {
    organizations: [{ id: 'bad', name: 'Bad' }, { id: 'good', name: 'Good' }],
    profiles: [{ id: 'emp', name: 'Emp', organization_id: 'good', role: 'EMPLOYEE', status: 'ACTIVE' }],
    settings: [setting('good', 'app_config', config), setting('good', 'holidays', [])],
    attendance: [], leaves: [], notifications: [], shifts: [],
  };
});
afterAll(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const badSettings: [string, Row[]][] = [
  ['app_config null', [setting('bad', 'app_config', 'null')]],
  ['app_config is SQL NULL', [{ ...setting('bad', 'app_config', ''), value: null }]],
  ['workingDays is a number', [setting('bad', 'app_config', { ...config, workingDays: 1 })]],
  ['timezone and times are objects', [setting('bad', 'app_config', { ...config, timezone: {}, autoAbsentTime: {}, officeEndTime: 5 })]],
  ...['null', '{}', '5', '[null]'].map((v): [string, Row[]] =>
    [`holidays ${v}`, [setting('bad', 'app_config', config), setting('bad', 'holidays', v)]]),
];

describe.each(badSettings)('another organization with %s', (_name, rows) => {
  beforeEach(() => { db.tables.settings.push(...rows); });

  it('does not stop auto-absent', async () => {
    expect((await run('cron-auto-absent')).status).toBe(200);
    expect(db.tables.attendance).toEqual([expect.objectContaining({ organization_id: 'good', status: 'ABSENT' })]);
  });
  it('does not stop reminders', async () => {
    db.tables.settings[1].value = JSON.stringify([{ date: '2026-12-30', name: 'Day' }]);
    expect((await run('cron-attendance-reminders')).status).toBe(200);
    expect(db.tables.notifications).toEqual([expect.objectContaining({ user_id: 'emp', title: 'Holiday Tomorrow: Day' })]);
  });
  it('does not stop the daily report', async () => {
    db.tables.profiles.push({ id: 'adm', name: 'Adm', organization_id: 'good', role: 'ADMIN', status: 'ACTIVE' });
    expect((await run('cron-daily-report')).status).toBe(200);
    expect(db.tables.notifications).toEqual([expect.objectContaining({ user_id: 'adm', title: 'Daily Attendance Report: 2026-12-29' })]);
  });
});

describe('cron-auto-close-sessions', () => {
  const open = (organization_id: string, date: string, o: Row = {}): Row =>
    ({ id: `${organization_id}-${date}-${++db.n}`, organization_id, employee_id: 'emp', date, status: 'PRESENT', check_out: null, ...o });
  const closed = (org: string) => db.tables.attendance.filter(r => r.organization_id === org && r.check_out);

  it('closes sessions although another organization has 500 future ones', async () => {
    db.tables.attendance = [
      ...Array.from({ length: 500 }, () => open('bad', '2099-01-01')), open('good', '2026-12-28')];
    await run('cron-auto-close-sessions');
    expect(closed('good')).toHaveLength(1);
    expect(closed('bad')).toHaveLength(0);
  });

  it.each(['null', '{"autoSessionCloseTime":"25:00"}', '{"autoSessionCloseTime":5,"timezone":7}'])(
    'survives the app_config %s of another organization', async value => {
      db.tables.settings.push(setting('bad', 'app_config', value));
      db.tables.attendance = [open('bad', '2026-12-28'), open('good', '2026-12-28')];
      expect((await run('cron-auto-close-sessions')).status).toBe(200);
      expect(closed('good')).toHaveLength(1);
    });

  it('goes on after a session it cannot close', async () => {
    db.tables.attendance = [open('good', '0000-99-99'), open('good', '2026-12-28')];
    await run('cron-auto-close-sessions');
    expect(closed('good')).toHaveLength(1);
  });

  it('keeps the closing rules', async () => {
    db.tables.attendance = [open('good', '2026-12-28'), open('good', '2026-12-29'), open('good', '2026-12-30')];
    await run('cron-auto-close-sessions'); // 23:55, before the default 23:59
    expect(closed('good').map(r => r.date)).toEqual(['2026-12-28']);
    expect(closed('good')[0].remarks).toBe(' [System: Auto-Closed Past Date]');
    vi.setSystemTime(new Date('2026-12-29T23:59:00Z'));
    await run('cron-auto-close-sessions');
    expect(closed('good').map(r => r.remarks)[1]).toBe(' [System: Max Time Reached]');
    expect(closed('good')).toHaveLength(2);
  });

  // [name, time zone, closing time, day of the session, check-in, stored check-out]
  it.each([
    ['Dhaka', 'Asia/Dhaka', '23:59', '2026-12-28', '2026-12-28T03:00:00+00:00', '2026-12-28T17:59:00.000Z'],
    ['Los Angeles in winter', 'America/Los_Angeles', '23:59', '2026-12-27', '2026-12-27T17:00:00+00:00', '2026-12-28T07:59:00.000Z'],
    ['New York in summer', 'America/New_York', '18:00', '2026-07-01', '2026-07-01T13:00:00+00:00', '2026-07-01T22:00:00.000Z'],
    ['New York, evening after the clocks go forward', 'America/New_York', '23:59', '2026-03-08', '2026-03-08T13:00:00+00:00', '2026-03-09T03:59:00.000Z'],
    ['New York, just after the clocks go forward', 'America/New_York', '03:30', '2026-03-08', '2026-03-08T05:30:00+00:00', '2026-03-08T07:30:00.000Z'],
    ['New York, evening after the clocks go back', 'America/New_York', '23:59', '2026-11-01', '2026-11-01T14:00:00+00:00', '2026-11-02T04:59:00.000Z'],
    ['UTC', 'UTC', '23:59', '2026-12-28', '2026-12-28T09:00:00+00:00', '2026-12-28T23:59:00.000Z'],
    ['a check-in after the closing time', 'Asia/Dhaka', '18:00', '2026-12-28', '2026-12-28T16:00:00+00:00', '2026-12-28T16:00:00.000Z'],
    ['no check-in time', 'Asia/Dhaka', '18:00', '2026-12-28', null, '2026-12-28T12:00:00.000Z'],
  ])('stores the closing time of the organization: %s', async (_name, timezone, autoSessionCloseTime, date, check_in, check_out) => {
    db.tables.settings[0] = setting('good', 'app_config', { ...config, timezone, autoSessionCloseTime });
    db.tables.attendance = [open('good', date, { check_in })];
    await run('cron-auto-close-sessions');
    expect(db.tables.attendance[0].check_out).toBe(check_out);
  });

  it('stores the closing time of the shift, which has seconds', async () => {
    db.tables.settings[0] = setting('good', 'app_config', { ...config, timezone: 'Asia/Dhaka' });
    db.tables.profiles[0].shift_id = 'shift';
    db.tables.shifts = [{ id: 'shift', auto_session_close_time: '20:30:00' }];
    db.tables.attendance = [open('good', '2026-12-28', { check_in: '2026-12-28T03:00:00+00:00' })];
    await run('cron-auto-close-sessions');
    expect(db.tables.attendance[0].check_out).toBe('2026-12-28T14:30:00.000Z');
  });
});

describe('cron-selfie-storage-cleanup', () => {
  const photo = (id: string, date: string): Row => ({ id, organization_id: 'good', date, selfie: `${id}/selfie.webp` });
  beforeEach(() => { db.tables.attendance = [photo('d10', '2026-12-19'), photo('d40', '2026-11-19'), photo('d70', '2026-10-20')]; });

  it('ignores the retention and the log of an organization', async () => {
    const own = setting('bad', 'selfie_cleanup_log', '{}');
    db.tables.settings.push(setting('bad', 'selfie_retention_days', '1'), own);
    await run('cron-selfie-storage-cleanup');
    expect(db.removed.sort()).toEqual(['d40/selfie.webp', 'd70/selfie.webp']);
    expect(own.value).toBe('{}');
    expect(db.tables.settings.find(s => s.key === 'selfie_cleanup_log' && s.organization_id === null)).toBeTruthy();
  });

  it('follows the platform value next to an organization value', async () => {
    db.tables.settings.push(setting('bad', 'selfie_retention_days', '1'), setting(null, 'selfie_retention_days', '60'));
    await run('cron-selfie-storage-cleanup');
    expect(db.removed).toEqual(['d70/selfie.webp']);
  });

  it('never goes below 7 days, and deletes nothing when the setting cannot be read', async () => {
    db.tables.settings.push(setting(null, 'selfie_retention_days', '1'));
    db.tables.attendance.push(photo('d3', '2026-12-26'));
    db.broken = 'settings';
    expect((await run('cron-selfie-storage-cleanup')).status).toBe(500);
    expect(db.removed).toEqual([]);
    db.broken = '';
    await run('cron-selfie-storage-cleanup');
    expect(db.removed).not.toContain('d3/selfie.webp');
    expect(db.removed).toContain('d10/selfie.webp');
  });
});

describe('public-ad-config', () => {
  it('serves only the platform row of a known slot', async () => {
    db.tables.settings.push(setting('bad', 'ad_config_blog-header', { customHtml: 'evil' }), setting(null, 'ad_config_other', {}));
    expect((await run('public-ad-config', 'blog-header', 'GET')).status).toBe(404);
    expect((await run('public-ad-config', 'other', 'GET')).status).toBe(404);
    db.tables.settings.push(setting(null, 'ad_config_blog-header', { customHtml: 'ours' }));
    expect(await (await run('public-ad-config', 'blog-header', 'GET')).json()).toEqual({ customHtml: 'ours' });
  });
});

// attendance.employee_id and leaves.employee_id hold the profile id, also for people with a staff number.
describe('employees with a staff number', () => {
  beforeEach(() => { db.tables.profiles[0].employee_id = 'EMP-7'; db.tables.profiles[0].shift_id = 'shift'; });
  const day = { organization_id: 'good', employee_id: 'emp', date: '2026-12-29', status: 'PRESENT' };

  it('are not marked absent after a check-in, even with two records', async () => {
    db.tables.attendance = [{ id: 'a', ...day }, { id: 'b', ...day }];
    await run('cron-auto-absent');
    expect(db.tables.attendance).toHaveLength(2);
  });
  it('are not marked absent on approved leave', async () => {
    db.tables.leaves = [{ organization_id: 'good', employee_id: 'emp', status: 'APPROVED', start_date: '2026-12-29', end_date: '2026-12-29' }];
    await run('cron-auto-absent');
    expect(db.tables.attendance).toHaveLength(0);
  });
  it('are marked absent under their profile id', async () => {
    await run('cron-auto-absent');
    expect(db.tables.attendance).toEqual([expect.objectContaining({ employee_id: 'emp', status: 'ABSENT' })]);
  });
  it('are not marked absent when attendance cannot be read', async () => {
    db.broken = 'attendance';
    await run('cron-auto-absent');
    expect(db.tables.attendance).toHaveLength(0);
    expect(db.tables.notifications).toHaveLength(0);
  });
  it('get their shift closing time and the notice', async () => {
    db.tables.shifts = [{ id: 'shift', auto_session_close_time: '23:00' }];
    db.tables.attendance = [{ id: 'a', ...day, check_out: null }];
    await run('cron-auto-close-sessions');
    expect(db.tables.attendance[0].remarks).toBe(' [System: Max Time Reached]');
    expect(db.tables.notifications).toEqual([expect.objectContaining({ user_id: 'emp', title: 'Your session was auto-closed' })]);
  });
  it('get one check-out reminder', async () => {
    db.tables.attendance = [{ id: 'a', ...day, check_in: '2026-12-29T09:00:00Z', check_out: null }];
    await run('cron-attendance-reminders');
    await run('cron-attendance-reminders');
    expect(db.tables.notifications).toEqual([expect.objectContaining({ user_id: 'emp', reference_type: 'ATTENDANCE_REMINDER' })]);
  });
});

describe('holiday alert', () => {
  beforeEach(() => {
    db.tables.settings[1].value = JSON.stringify([{ date: '2026-12-30', name: 'Day' }]);
    db.tables.profiles.push({ ...db.tables.profiles[0], id: 'emp2' }, { ...db.tables.profiles[0], id: 'emp3' });
  });
  it('reaches everyone once, however often the job runs', async () => {
    for (let i = 0; i < 3; i++) await run('cron-attendance-reminders');
    expect(db.tables.notifications.map(n => n.user_id)).toEqual(['emp', 'emp2', 'emp3']);
  });
  it('is not sent when earlier alerts cannot be read', async () => {
    db.broken = 'notifications';
    await run('cron-attendance-reminders');
    expect(db.tables.notifications).toHaveLength(0);
  });
});

it('the selfie cleanup keeps a photo that belongs to another record', async () => {
  const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222';
  const row = (id: string, selfie: string) => ({ id, organization_id: 'good', date: '2026-01-01', selfie });
  db.tables.attendance = [row(a, `${a}/selfie.webp`), row(b, `${a}/other.webp`), row('c', 'oldsystem123456/photo.jpg')];
  await run('cron-selfie-storage-cleanup');
  expect(db.removed.sort()).toEqual([`${a}/selfie.webp`, 'oldsystem123456/photo.jpg']);
  expect(db.tables.attendance.every(r => r.selfie === null)).toBe(true);
});

it('both copies of the selfie path rule are the same', async () => {
  const fs = await import('node:fs');
  const server = fs.readFileSync('supabase/functions/_shared/selfiePath.ts', 'utf8');
  expect(server.slice(server.indexOf('\n') + 1)).toBe(fs.readFileSync('src/utils/selfiePath.ts', 'utf8'));
});

it('the selfie cleanup handles more records than one batch', async () => {
  db.tables.attendance = Array.from({ length: 1200 }, (_, i) => ({ id: `r${i}`, organization_id: 'good', date: '2026-01-01', selfie: `r${i}/selfie.webp` }));
  await run('cron-selfie-storage-cleanup');
  expect(db.removed).toHaveLength(1200);
  expect(db.tables.attendance.every(r => r.selfie === null)).toBe(true);
});

it('the selfie cleanup keeps the path of a photo that could not be deleted', async () => {
  db.tables.attendance = [{ id: 'r1', organization_id: 'good', date: '2026-01-01', selfie: 'r1/selfie.webp' }];
  db.storageError = 'storage is down';
  await run('cron-selfie-storage-cleanup');
  expect(db.tables.attendance[0].selfie).toBe('r1/selfie.webp');
});

// performance_reviews.employee_id and line_manager_id hold the profile id, and an unsent review is a DRAFT.
describe('cron-review-transitions', () => {
  const review = (id: string, status: string, o: Row = {}): Row =>
    ({ id, organization_id: 'good', cycle_id: 'c', employee_id: 'emp', line_manager_id: 'boss', status, ...o });
  const sent = () => db.tables.notifications.map(n => [n.user_id, n.title]);

  beforeEach(() => {
    db.tables.profiles = [
      { id: 'emp', name: 'Emp', employee_id: 'EMP-7', organization_id: 'good', role: 'EMPLOYEE', status: 'ACTIVE' },
      { id: 'boss', name: 'Boss', employee_id: 'EMP-1', organization_id: 'good', role: 'MANAGER', status: 'ACTIVE' },
    ];
    db.tables.review_cycles = [{ id: 'c', organization_id: 'good', name: 'Q4', is_active: true, status: 'OPEN',
      start_date: '2026-10-01', end_date: '2026-12-15', review_start_date: '2026-12-16', review_end_date: '2027-01-01' }];
  });

  it('reminds the employee of a draft, in the app and by email', async () => {
    db.resendKey = 'k';
    const mail = vi.fn(async (_url: string, _init: { body: string }) => new Response('{}'));
    vi.stubGlobal('fetch', mail);
    db.tables.performance_reviews = [review('r', 'DRAFT')];
    await run('cron-review-transitions');
    expect(sent()).toEqual([['emp', 'Review deadline in 3 days']]);
    expect(mail.mock.calls.map(c => JSON.parse(c[1].body).to)).toEqual([['emp@example.test']]);
  });
  it('reminds the manager once about submitted reviews', async () => {
    db.tables.performance_reviews = [review('r', 'SELF_REVIEW_SUBMITTED'), review('r2', 'SELF_REVIEW_SUBMITTED')];
    await run('cron-review-transitions');
    expect(sent()).toEqual([['boss', 'Review deadline in 3 days']]);
  });
  it('sends nothing about finished reviews, or to someone of another organization', async () => {
    db.tables.profiles.push({ id: 'other', name: 'Other', organization_id: 'bad', role: 'EMPLOYEE', status: 'ACTIVE' });
    db.tables.performance_reviews = [review('r', 'COMPLETED'), review('r2', 'MANAGER_REVIEWED'),
      review('r3', 'DRAFT', { employee_id: 'other' }), review('r4', 'SELF_REVIEW_SUBMITTED', { line_manager_id: 'other' })];
    await run('cron-review-transitions');
    expect(sent()).toEqual([]);
  });
  it('tells the employee when the cycle closed without their self-assessment', async () => {
    db.tables.review_cycles[0].review_end_date = '2026-12-28';
    db.tables.performance_reviews = [review('r', 'DRAFT'), review('r2', 'COMPLETED', { employee_id: 'boss' })];
    await run('cron-review-transitions');
    expect(db.tables.review_cycles[0]).toMatchObject({ is_active: false, status: 'CLOSED' });
    await run('cron-review-transitions');
    expect(sent()).toEqual([['emp', 'Review Cycle Closed']]);
  });
  it.each([['with a deadline', '2027-01-20'], ['without a deadline', null]])(
    'opens a cycle once, on its review start date: %s', async (_name, review_end_date) => {
      Object.assign(db.tables.review_cycles[0], { is_active: false, status: 'UPCOMING', review_start_date: '2026-12-29', review_end_date });
      await run('cron-review-transitions');
      await run('cron-review-transitions');
      expect(db.tables.review_cycles[0]).toMatchObject({ is_active: true, status: 'OPEN' });
      expect(sent()).toEqual([['emp', 'Performance Review Cycle Open'], ['boss', 'Performance Review Cycle Open']]);
    });
  it.each([
    ['an open cycle after its period, before the deadline', { review_end_date: '2027-01-20' }],
    ['an open cycle on its deadline', { review_end_date: '2026-12-29' }],
    ['an open cycle without a deadline', { review_end_date: null }],
    ['a cycle whose period runs but whose reviews start later', { is_active: false, status: 'UPCOMING', end_date: '2027-02-01', review_start_date: '2027-01-15', review_end_date: '2027-01-30' }],
    ['a cycle without a review start', { is_active: false, status: 'UPCOMING', review_start_date: null }],
    ['a cycle whose deadline passed before it opened', { is_active: false, status: 'UPCOMING', review_end_date: '2026-12-28' }],
    ['a cycle that HR closed early', { is_active: false, status: 'CLOSED', review_end_date: '2027-01-20' }],
  ])('leaves alone %s', async (_name, change) => {
    Object.assign(db.tables.review_cycles[0], change);
    const before = { ...db.tables.review_cycles[0] };
    db.tables.performance_reviews = [review('r', 'DRAFT')];
    await run('cron-review-transitions');
    expect(db.tables.review_cycles[0]).toEqual(before);
    expect(sent()).toEqual([]);
  });
});
