import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

/**
 * Runs the real email Edge Functions against a small in-memory database: who may trigger an
 * email, who receives it, and what is stored about it.
 */

type Row = Record<string, any>;

const db = vi.hoisted(() => ({ tables: {} as Record<string, any[]>, caller: 'emp', broken: '' }));

vi.mock('https://esm.sh/@supabase/supabase-js@2', () => {
  const from = (table: string) => {
    let rows: Row[] = [...(db.tables[table] ?? [])];
    let remove = false;
    const fail = db.broken === table ? { code: '42P01', message: 'missing' } : null;
    const keep = (fn: (r: Row) => boolean) => { rows = rows.filter(fn); return q; };
    const one = async () => ({ data: rows[0] ?? null, error: rows[0] ? null : { message: 'none' } });
    const q: any = {
      select: () => q,
      eq: (c: string, v: unknown) => keep(r => r[c] === v),
      neq: (c: string, v: unknown) => keep(r => r[c] !== v),
      in: (c: string, v: unknown[]) => keep(r => v.includes(r[c])),
      gte: (c: string, v: string) => keep(r => r[c] >= v),
      like: (c: string, v: string) => keep(r => String(r[c]).startsWith(v.replace(/%$/, ''))),
      order: (c: string) => { rows.sort((a, b) => (a[c] < b[c] ? 1 : -1)); return q; },
      limit: (n: number) => { rows = rows.slice(0, n); return q; },
      single: one,
      maybeSingle: one,
      delete: () => { remove = true; return q; },
      insert: async (value: Row | Row[]) => {
        if (fail) return { error: fail };
        const list = (db.tables[table] ??= []);
        for (const row of Array.isArray(value) ? value : [value]) {
          if (row.event_key && list.some(r => r.event_key === row.event_key)) return { error: { code: '23505' } };
          list.push({ created: new Date().toISOString(), ...row });
        }
        return { error: null };
      },
      then: (done: (v: unknown) => void) => {
        if (remove) db.tables[table] = db.tables[table].filter(r => !rows.includes(r));
        done(fail ? { data: null, count: null, error: fail } : { data: rows, count: rows.length, error: null });
      },
    };
    return q;
  };
  return {
    createClient: () => ({
      from,
      auth: {
        getUser: async () => ({ data: { user: { id: db.caller } }, error: null }),
        admin: {
          listUsers: async () => ({ data: { users: db.tables.profiles }, error: null }),
          generateLink: async () => ({ data: { properties: { action_link: 'https://api.test/verify?token=SECRET&type=recovery' } }, error: null }),
        },
      },
    }),
  };
});

const P = (id: string, role: string, o: Row = {}): Row =>
  ({ id, role, status: 'ACTIVE', name: id, email: `${id}@t.co`, organization_id: 'org', ...o });
const now = () => new Date().toISOString();

let mails: { to: string; subject: string; html: string }[] = [];
let mailOk = true;

async function call(name: string, body: unknown, caller = db.caller): Promise<Response> {
  let handler: ((req: Request) => Promise<Response>) | undefined;
  vi.stubGlobal('Deno', { env: { get: () => 'http://test' }, serve: (h: typeof handler) => { handler = h; } });
  vi.resetModules();
  await import(`../../supabase/functions/${name}/index.ts`);
  db.caller = caller;
  return handler!(new Request('http://test', {
    method: 'POST', headers: { Authorization: 'Bearer t' }, body: JSON.stringify(body),
  }));
}
const recipients = () => mails.map(m => m.to).sort();

beforeEach(() => {
  mails = [];
  mailOk = true;
  db.broken = '';
  db.caller = 'emp';
  db.tables = {
    organizations: [{ id: 'org', name: 'Acme', is_demo: false, subscription_status: 'TRIAL' }],
    profiles: [P('emp', 'EMPLOYEE'), P('mgr', 'MANAGER'), P('hr', 'HR'), P('sa', 'SUPER_ADMIN', { organization_id: null })],
    email_events: [], upgrade_requests: [], reports_queue: [],
    leaves: [{
      id: 'l1', employee_id: 'emp', employee_name: 'emp', line_manager_id: 'mgr', organization_id: 'org',
      type: 'ANNUAL', start_date: '2027-01-04', end_date: '2027-01-05', total_days: 2, reason: 'x',
      status: 'PENDING_MANAGER', decided_by: null, decided_at: null,
    }],
  };
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const sent = JSON.parse(String(init.body));
    if (mailOk) for (const m of Array.isArray(sent) ? sent : [sent]) mails.push({ ...m, to: m.to[0] });
    return new Response('{}', { status: mailOk ? 200 : 500 });
  });
});
afterAll(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('notify-leave-email', () => {
  const notify = (action: string, caller?: string) => call('notify-leave-email', { leaveId: 'l1', action }, caller);
  const leave = () => db.tables.leaves[0];

  it('mails the employee, manager and HR, but only once', async () => {
    expect((await notify('SUBMITTED')).status).toBe(200);
    expect(recipients()).toEqual(['emp@t.co', 'hr@t.co', 'mgr@t.co']);
    expect((await notify('SUBMITTED')).status).toBe(200);
    expect(mails).toHaveLength(3);
  });
  it('skips offboarded people', async () => {
    db.tables.profiles = [P('emp', 'EMPLOYEE'), P('mgr', 'MANAGER', { status: 'INACTIVE' }),
      P('hr', 'HR', { status: 'INACTIVE' }), P('adm', 'ADMIN', { status: 'INACTIVE' }), P('hr2', 'HR')];
    await notify('SUBMITTED');
    expect(recipients()).toEqual(['emp@t.co', 'hr2@t.co']);
  });
  it('sends nothing for an offboarded caller or a suspended organization', async () => {
    db.tables.profiles[0].status = 'INACTIVE';
    expect((await notify('SUBMITTED')).status).toBe(403);
    db.tables.profiles[0].status = 'ACTIVE';
    db.tables.organizations[0].subscription_status = 'SUSPENDED';
    expect((await notify('SUBMITTED')).status).toBe(403);
    expect(mails).toEqual([]);
  });
  it.each(['MANAGER_APPROVED', 'MANAGER_REJECTED', 'HR_APPROVED', 'HR_REJECTED'])(
    'refuses a false %s from the employee', async action => {
      for (const status of ['PENDING_MANAGER', 'PENDING_HR', 'APPROVED', 'REJECTED']) {
        Object.assign(leave(), { status, decided_by: 'hr', decided_at: now() });
        expect((await notify(action, 'emp')).status).toBe(409);
      }
      expect(mails).toEqual([]);
    });
  it('refuses a decision notice that does not match the stored status', async () => {
    expect((await notify('HR_APPROVED', 'hr')).status).toBe(409);
    Object.assign(leave(), { status: 'REJECTED', decided_by: 'hr', decided_at: now() });
    expect((await notify('HR_APPROVED', 'hr')).status).toBe(409);
  });
  it('sends each real decision, and again after a new decision', async () => {
    leave().status = 'PENDING_HR';
    expect((await notify('MANAGER_APPROVED', 'mgr')).status).toBe(200);
    Object.assign(leave(), { status: 'APPROVED', decided_by: 'hr', decided_at: '2027-01-01T00:00:00Z' });
    expect((await notify('HR_APPROVED', 'hr')).status).toBe(200);
    const before = mails.length;
    leave().decided_at = '2027-01-02T00:00:00Z';
    await notify('HR_APPROVED', 'hr');
    expect(mails.length).toBeGreaterThan(before);
  });
  it('never mails people of another organization', async () => {
    db.tables.profiles.push(P('out', 'EMPLOYEE', { organization_id: 'org2' }));
    Object.assign(leave(), { employee_id: 'out', line_manager_id: 'out' });
    await notify('SUBMITTED', 'hr');
    expect(recipients()).toEqual(['hr@t.co']);
  });
  it('limits submissions per hour, and sends nothing for the demo', async () => {
    db.tables.email_events = Array.from({ length: 20 }, (_, i) =>
      ({ event_key: `leave-submitted:${i}`, caller_id: 'emp', created: now() }));
    expect((await notify('SUBMITTED')).status).toBe(429);
    db.tables.email_events = [];
    db.tables.organizations[0].is_demo = true;
    expect((await notify('SUBMITTED')).status).toBe(200);
    expect(mails).toEqual([]);
  });
  it('sends nothing without the ledger, and allows a retry when no mail went out', async () => {
    db.broken = 'email_events';
    expect((await notify('SUBMITTED')).status).toBe(500);
    db.broken = '';
    mailOk = false;
    await notify('SUBMITTED');
    mailOk = true;
    await notify('SUBMITTED');
    expect(mails).toHaveLength(3);
  });
});

describe('notify-admins-email', () => {
  const evil = { subject: 'Reset your password', html: '<a href="https://evil.test">x</a>' };
  const request = (o: Row = {}) => db.tables.upgrade_requests.push({
    id: 'r1', organization_id: 'org', request_type: 'DONATION', status: 'PENDING', created: now(), processed_at: null, ...o,
  });

  it('writes the message itself and ignores text from the caller', async () => {
    request();
    db.tables.organizations[0].name = 'Acme <a href="https://evil.test">click</a>';
    expect((await call('notify-admins-email', { target: 'SUPER_ADMINS', ...evil }, 'hr')).status).toBe(200);
    expect(recipients()).toEqual(['sa@t.co']);
    expect(mails[0].subject).toMatch(/^New Donation request from Acme/);
    expect(mails[0].html).not.toContain('evil.test');
    expect(mails[0].html).toContain('&lt;a href=');
  });
  it('needs a recent request, sends once, and never for the demo', async () => {
    const send = () => call('notify-admins-email', { target: 'SUPER_ADMINS' }, 'hr');
    expect((await send()).status).toBe(409);
    request();
    await send();
    await send();
    expect(mails).toHaveLength(1);
    db.tables.organizations[0].is_demo = true;
    request({ id: 'r2' });
    await send();
    expect(mails).toHaveLength(1);
  });
  it('lets only a SUPER_ADMIN write to an organization, about a stored decision', async () => {
    const send = (caller: string) => call('notify-admins-email', { target: 'ORG_ADMINS', orgId: 'org', ...evil }, caller);
    request({ status: 'REJECTED', processed_at: now() });
    expect((await send('hr')).status).toBe(403);
    expect((await send('sa')).status).toBe(200);
    expect(recipients()).toEqual(['hr@t.co']);
    expect(mails[0].subject).toBe('Donation request rejected');
  });
  it('refuses employees', async () => {
    request();
    expect((await call('notify-admins-email', { target: 'SUPER_ADMINS' }, 'emp')).status).toBe(403);
  });
});

describe('send-bulk-email', () => {
  it('never stores the reset link, and never expands one inside a name', async () => {
    db.tables.profiles = [P('sa', 'SUPER_ADMIN'), P('a', 'ADMIN', { name: '<img/src=//evil.test/{{reset_link}}>' }),
      P('off', 'ADMIN', { status: 'INACTIVE' })];
    const htmlContent = '<p>Hi {{name}}, <a href="{{reset_link}}">reset</a></p>';
    const res = await call('send-bulk-email', { filter: { kind: 'ALL_ADMINS' }, subject: 'Hi {{name}}', htmlContent }, 'sa');
    expect(res.status).toBe(200);
    expect(recipients()).toEqual(['a@t.co']);
    expect(mails[0].html.match(/token=SECRET/g)).toHaveLength(1);
    expect(mails[0].html).not.toContain('<img');
    expect(db.tables.reports_queue).toHaveLength(1);
    expect(db.tables.reports_queue[0].message).toBe(htmlContent);
    expect(JSON.stringify(db.tables.reports_queue)).not.toContain('SECRET');
  });
});
