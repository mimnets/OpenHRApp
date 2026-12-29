import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

/** Runs the real register and demo-reset Edge Functions against a small in-memory database. */

type Row = Record<string, any>;

const db = vi.hoisted(() => ({
  tables: {} as Record<string, any[]>,
  users: [] as any[],
  rate: { data: true as unknown, error: null as unknown },
  rpc: [] as any[],
  uploads: [] as string[],
  removed: [] as string[],
  updatedUsers: [] as any[],
  failUpsert: false,
  failRemove: false,
  onUpdateUser: () => {},
  signIn: [] as any[],
  n: 0,
}));

vi.mock('https://esm.sh/@supabase/supabase-js@2', () => {
  const from = (table: string) => {
    db.tables[table] ??= [];
    const filters: ((r: Row) => boolean)[] = [];
    let page: [number, number] | null = null;
    let inserted: Row[] | null = null;
    let op: 'read' | 'update' | 'delete' = 'read';
    let values: Row = {};
    const keep = (fn: (r: Row) => boolean) => { filters.push(fn); return q; };
    // Filters and writes run when awaited, in one step, like a single SQL statement.
    const run = () => {
      let live = inserted ?? db.tables[table].filter(row => filters.every(fn => fn(row)));
      if (page) live = live.slice(page[0], page[1] + 1);
      if (op === 'update') live.forEach(r => Object.assign(r, values));
      if (op === 'delete') db.tables[table] = db.tables[table].filter(r => !live.includes(r));
      return { data: live, error: null };
    };
    const one = async () => ({ data: run().data[0] ?? null, error: null });
    const add = (value: Row | Row[]) => {
      const list = (Array.isArray(value) ? value : [value]).map(r => ({ id: `${table}-${++db.n}`, ...r }));
      db.tables[table].push(...list);
      return list;
    };
    const q: any = {
      select: () => q,
      eq: (c: string, v: unknown) => keep(r => r[c] === v),
      is: (c: string, v: unknown) => keep(r => (r[c] ?? null) === v),
      neq: (c: string, v: unknown) => keep(r => r[c] !== v),
      in: (c: string, v: unknown[]) => keep(r => v.includes(r[c])),
      gte: (c: string, v: string) => keep(r => r[c] != null && r[c] >= v),
      not: (c: string, _op: string, v: string) => keep(r => !v.slice(1, -1).split(',').includes(r[c])),
      order: () => q,
      limit: () => q,
      range: (a: number, b: number) => { page = [a, b]; return q; },
      single: one,
      maybeSingle: one,
      update: (v: Row) => { op = 'update'; values = v; return q; },
      delete: () => { op = 'delete'; return q; },
      insert: (v: Row | Row[]) => { inserted = add(v); return q; },
      upsert: async (v: Row, o?: Row) => {
        if (db.failUpsert) return { error: { message: 'refused' } };
        const old = db.tables[table].find(r => (v.id ? r.id === v.id : r.key === v.key));
        if (old && o?.ignoreDuplicates) return { error: null };
        if (old) Object.assign(old, v); else add(v);
        return { error: null };
      },
      then: (ok: (v: unknown) => void) => ok(run()),
    };
    return q;
  };
  return {
    createClient: () => ({
      from,
      rpc: async (_name: string, args: unknown) => { db.rpc.push(args); return db.rate; },
      storage: {
        from: (bucket: string) => ({
          upload: async (path: string) => { db.uploads.push(path); return { error: null }; },
          remove: async (paths: string[]) => { if (db.failRemove && bucket === 'selfies') return { error: { message: 'down' } }; db.removed.push(...paths.map(p => `${bucket}/${p}`)); return { error: null }; },
          list: async () => ({ data: [{ name: 'logo.png' }], error: null }),
        }),
      },
      auth: {
        signInWithPassword: async () => db.signIn.shift(),
        getUser: async () => ({ data: { user: { id: 'u1', email: 'New@x.co', email_confirmed_at: 'yes' } } }),
        admin: {
          createUser: async ({ email }: Row) => {
            const user = { id: `user-${++db.n}`, email };
            db.users.push(user);
            return { data: { user }, error: null };
          },
          getUserById: async (id: string) => ({ data: { user: db.users.find(u => u.id === id) ?? null } }),
          updateUserById: async (id: string, v: Row) => { db.onUpdateUser(); db.updatedUsers.push({ id, ...v }); return { error: null }; },
          generateLink: async () => ({ data: { properties: { email_otp: '123456' } }, error: null }),
        },
      },
    }),
  };
});

let mails: { to: string[]; subject: string }[] = [];

async function load(name: string) {
  let handler: ((req: Request) => Promise<Response>) | undefined;
  const env: Record<string, string> = {
    RESEND_API_KEY: 'k', CRON_SECRET: 'c', DEMO_USER_PASSWORD: 'demo-pass', SUPABASE_URL: 'http://test',
  };
  vi.stubGlobal('Deno', { env: { get: (k: string) => env[k] }, serve: (h: typeof handler) => { handler = h; } });
  vi.resetModules();
  await import(`../../supabase/functions/${name}/index.ts`);
  return handler!;
}

const request = (fields: Record<string, unknown>, headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: new Headers({ Authorization: 'Bearer t', ...headers }),
  formData: async () => ({ get: (k: string) => fields[k] ?? null }),
}) as unknown as Request;

beforeEach(() => {
  mails = [];
  Object.assign(db, {
    tables: { profiles: [], organizations: [], registration_attempts: [] },
    users: [], rate: { data: true, error: null }, rpc: [], uploads: [], removed: [], updatedUsers: [],
    failUpsert: false, failRemove: false, onUpdateUser: () => {}, signIn: [], n: 0,
  });
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  // The minimum answer time would only slow the tests down.
  vi.stubGlobal('setTimeout', (fn: () => void) => { queueMicrotask(fn); return 0; });
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    mails.push(JSON.parse(String(init.body)));
    return new Response('{}', { status: 200 });
  });
});
afterAll(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('register, step 1', () => {
  const start = async (email: string, headers = {}) =>
    (await load('register'))(request({ step: 'start', email }, headers));

  it('answers the same for a new and a registered address, and tells only the mailbox', async () => {
    db.tables.profiles = [{ id: 'p', email: 'old@x.co', organization_id: 'o', role: 'ADMIN' }];
    db.tables.registration_attempts = [{ id: 'a', email: 'old@x.co' }, { id: 'b', email: 'new@x.co' }];
    const known = await start('old@x.co');
    const fresh = await start('new@x.co');
    expect(known.status).toBe(200);
    expect([fresh.status, await fresh.text()]).toEqual([known.status, await known.text()]);
    expect(mails.map(m => m.subject)).toEqual([
      'You already have an OpenHRApp account', '123456 is your OpenHRApp verification code',
    ]);
    // Only the address that got a code may continue to step 3.
    expect(db.tables.registration_attempts.map(r => !!r.code_sent_at)).toEqual([false, true]);
  });

  it('stops when the rate limit cannot be checked, or is reached', async () => {
    db.rate = { data: null, error: { message: 'down' } };
    expect((await start('new@x.co')).status).toBe(503);
    db.rate = { data: false, error: null };
    expect((await start('new@x.co')).status).toBe(429);
    expect(mails).toEqual([]);
  });

  it.each([
    ['6.6.6.6, 203.0.113.9, 172.18.0.5', '203.0.113.9'],
    ['203.0.113.9', '203.0.113.9'],
    ['10.0.0.1, ::ffff:172.18.0.5', null],
    ['x'.repeat(9000), null],
    ['', null],
  ])('takes the address from our own proxy: %#', async (header, ip) => {
    await start('new@x.co', { 'x-forwarded-for': header, 'cf-connecting-ip': '6.6.6.6' });
    expect(db.rpc[0].p_ip).toBe(ip);
  });
});

describe('register, step 3', () => {
  const finish = async (extra: Record<string, unknown> = {}) =>
    (await load('register'))(request({ orgName: 'Acme', adminName: 'A', password: 'password1', country: 'US', ...extra }));
  const sent = () => { db.tables.registration_attempts = [{ id: 'a', email: 'new@x.co', code_sent_at: new Date().toISOString() }]; };

  it('needs a code from step 1', async () => {
    db.tables.registration_attempts = [{ id: 'a', email: 'new@x.co' }];
    expect((await finish()).status).toBe(409);
    expect(db.tables.organizations).toEqual([]);
  });

  it('creates one organization for parallel requests', async () => {
    sent();
    db.tables.profiles = [{ id: 'sa', role: 'SUPER_ADMIN', email: 'sa@x.co' }];
    const handler = await load('register');
    const body = { orgName: 'Acme', adminName: 'A', password: 'password1', country: 'US' };
    const all = await Promise.all([1, 2, 3, 4].map(() => handler(request(body))));
    expect(all.map(r => r.status).sort()).toEqual([200, 409, 409, 409]);
    expect(db.tables.organizations).toHaveLength(1);
    expect(mails).toHaveLength(1);
  });

  it('keeps the first organization when a second request with a new code overlaps', async () => {
    sent();
    const handler = await load('register');
    const body = { orgName: 'Acme', adminName: 'A', password: 'password1', country: 'US' };
    const row = { id: 'u1', email: 'new@x.co', role: 'EMPLOYEE', organization_id: null as string | null };
    db.tables.profiles = [row];
    // The first request links the profile while the second is still working.
    db.onUpdateUser = () => { row.organization_id = 'first'; };
    expect((await handler(request(body))).status).toBe(409);
    expect(row.organization_id).toBe('first');
    expect(db.tables.organizations).toEqual([]);
  });

  it('removes the organization and allows a retry when the profile fails', async () => {
    sent();
    db.failUpsert = true;
    expect((await finish()).status).toBe(500);
    expect(db.tables.organizations).toEqual([]);
    db.failUpsert = false;
    expect((await finish()).status).toBe(200);
  });

  it('never uses the logo file name', async () => {
    sent();
    await finish({ logo: new File(['x'], 'a./../../other/logo.png', { type: 'image/png' }) });
    expect(db.uploads).toEqual([`${db.tables.organizations[0].id}/logo.png`]);
    sent();
    db.uploads = [];
    db.tables.profiles = [];
    await finish({ logo: new File(['x'], 'logo.png', { type: 'image/svg+xml' }) });
    expect(db.uploads).toEqual([]);
  });
});

describe('demo-reset', () => {
  const reset = async () => (await load('demo-reset'))(
    new Request('http://test', { method: 'POST', headers: { Authorization: 'Bearer c' } }));

  beforeEach(() => {
    db.tables = {
      organizations: [{ id: 'demo', is_demo: true, name: 'Hacked', address: 'x', logo: 'demo/logo.png' }],
      profiles: [
        { id: 'adm', email: 'demo-admin@openhrapp.com', organization_id: 'demo', role: 'ADMIN', verified: false, mobile: '1' },
        { id: 'victim', email: 'demo-manager@openhrapp.com', organization_id: 'other', role: 'EMPLOYEE' },
      ],
      attendance: [{ id: 'att', organization_id: 'demo', selfie: 'other/selfie.webp' }],
      audit_logs: [{ id: 1, organization_id: 'demo', table_name: 'attendance', record_id: 'old' }, { id: 2, organization_id: 'other' }],
      settings: [{ key: 'ad_config', organization_id: 'demo' }, { key: 'ad_config', organization_id: 'other' }],
      performance_reviews: [], review_cycles: [], notifications: [], announcements: [], leaves: [],
      teams: [{ id: 't-old', name: 'Rude', organization_id: 'demo' }, { id: 't-other', organization_id: 'other' }],
      shifts: [{ id: 's-old', organization_id: 'demo' }, { id: 's-other', organization_id: 'other' }],
    };
    db.users = [{ id: 'adm', email: 'demo-admin@openhrapp.com' }, { id: 'victim', email: 'real@x.co' }];
  });

  it('restores the shared logins and the organization', async () => {
    expect((await reset()).status).toBe(200);
    expect(db.updatedUsers).toEqual([expect.objectContaining({ id: 'adm', password: 'demo-pass' })]);
    expect(db.tables.profiles[0]).toMatchObject({ verified: true, status: 'ACTIVE', mobile: null });
    expect(db.tables.organizations[0]).toMatchObject({ name: 'Demo Corp', address: null, logo: null });
  });

  it('does not move an account whose login is not the demo address', async () => {
    await reset();
    expect(db.tables.profiles.find(p => p.id === 'victim')).toMatchObject({ organization_id: 'other', role: 'EMPLOYEE' });
  });

  it('deletes photos by record id, extra settings and the audit log, only for the demo', async () => {
    await reset();
    expect(db.removed).toContain('selfies/att/selfie.webp');
    expect(db.removed).not.toContain('selfies/other/selfie.webp');
    expect(db.tables.audit_logs.map(r => r.organization_id)).toEqual(['other']);
    expect(db.tables.settings.filter(r => r.key === 'ad_config').map(r => r.organization_id)).toEqual(['other']);
  });

  it('also deletes photos of check-ins that only the audit log still lists', async () => {
    await reset();
    expect(db.removed).toContain('selfies/old/selfie.webp');
  });

  it('keeps the audit log when a photo could not be deleted', async () => {
    db.failRemove = true;
    expect((await reset()).status).toBe(500);
    expect(db.tables.audit_logs.map(r => r.id)).toContain(1);
  });

  it('seeds leave and attendance under the profile ids', async () => {
    await reset();
    const { leaves, attendance } = db.tables;
    expect(leaves).not.toHaveLength(0);
    for (const r of [...leaves, ...attendance]) {
      expect(db.tables.profiles.some(p => p.id === r.employee_id && p.organization_id === 'demo')).toBe(true);
    }
    const today = new Date().toISOString().slice(0, 10);
    expect(attendance.every(r => r.date < today)).toBe(true);
    // Nobody has a check-in on a day of approved leave.
    const off = leaves.filter(l => l.status === 'APPROVED');
    expect(attendance.some(r => off.some(l =>
      l.employee_id === r.employee_id && l.start_date <= r.date && r.date <= l.end_date))).toBe(false);
    // Office hours in New York, in winter and in summer time.
    const present = attendance.filter(r => r.status === 'PRESENT');
    expect(present.length).toBeGreaterThan(0);
    for (const r of present) {
      const time = new Date(r.check_in).toLocaleTimeString('en-GB', { timeZone: 'America/New_York' });
      expect(time >= '08:30' && time < '09:00').toBe(true);
    }
  });

  it('replaces teams and shifts, only in the demo', async () => {
    await reset();
    expect(db.tables.teams.map(t => t.name ?? t.id)).toEqual(['t-other', 'Engineering', 'Marketing']);
    expect(db.tables.shifts.map(s => s.name ?? s.id)).toEqual(['s-other', 'Default Shift']);
  });
});

describe('demo-login', () => {
  const login = async () => (await load('demo-login'))(
    new Request('http://test', { method: 'POST', body: '{"role":"admin"}' }));
  const refused = (code: string) => ({ data: { session: null }, error: { code, message: code } });
  const session = { data: { session: { access_token: 'a', refresh_token: 'r', expires_in: 1 } }, error: null };

  beforeEach(() => {
    db.tables.organizations = [{ id: 'demo', is_demo: true }];
    db.tables.profiles = [{ id: 'adm', email: 'demo-admin@openhrapp.com', organization_id: 'demo', status: 'INACTIVE' }];
    db.users = [{ id: 'adm', email: 'demo-admin@openhrapp.com' }];
  });

  it.each(['invalid_credentials', 'user_banned'])('repairs the account after %s', async code => {
    db.signIn = [refused(code), session];
    expect((await login()).status).toBe(200);
    expect(db.updatedUsers).toEqual([expect.objectContaining({ id: 'adm', password: 'demo-pass' })]);
    expect(db.tables.profiles[0].status).toBe('ACTIVE');
  });

  it('changes nothing for other errors or another login', async () => {
    db.signIn = [refused('over_request_rate_limit')];
    expect((await login()).status).toBe(500);
    db.users[0].email = 'real@x.co';
    db.signIn = [refused('invalid_credentials')];
    expect((await login()).status).toBe(500);
    expect(db.updatedUsers).toEqual([]);
    expect(db.signIn).toEqual([]); // both sign-ins were really tried
  });
});
