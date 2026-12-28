import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

/** Runs the real notify-leave-email handler: offboarded people must not get leave details. */

const db = vi.hoisted(() => ({ profiles: [] as any[], leave: {} as any, orgStatus: 'ACTIVE' }));

vi.mock('https://esm.sh/@supabase/supabase-js@2', () => ({
  createClient: () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'emp' } }, error: null }) },
    from: (table: string) => {
      let rows: any[] = table === 'profiles' ? [...db.profiles]
        : table === 'leaves' ? [db.leave]
        : [{ id: 'org', subscription_status: db.orgStatus }];
      const one = async () => ({ data: rows[0] ?? null, error: rows[0] ? null : { message: 'none' } });
      const q: any = {
        select: () => q,
        eq: (c: string, v: unknown) => { rows = rows.filter(r => r[c] === v); return q; },
        neq: (c: string, v: unknown) => { rows = rows.filter(r => r[c] !== v); return q; },
        in: (c: string, v: unknown[]) => { rows = rows.filter(r => v.includes(r[c])); return q; },
        single: one,
        maybeSingle: one,
        then: (done: (v: unknown) => void) => done({ data: rows, error: null }),
      };
      return q;
    },
  }),
}));

const P = (id: string, role: string, status = 'ACTIVE') =>
  ({ id, role, status, name: id, email: `${id}@t.co`, organization_id: 'org' });

describe('notify-leave-email recipients', () => {
  const sent: string[] = [];
  let handler: (req: Request) => Promise<Response>;

  beforeEach(async () => {
    sent.length = 0;
    db.orgStatus = 'ACTIVE';
    db.leave = {
      id: 'l1', employee_id: 'emp', employee_name: 'emp', line_manager_id: 'mgr', organization_id: 'org',
      type: 'ANNUAL', start_date: '2027-01-04', end_date: '2027-01-05', total_days: 2,
      reason: 'x', status: 'PENDING_MANAGER',
    };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)).to[0]);
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('Deno', { env: { get: () => 'http://test' }, serve: (h: typeof handler) => { handler = h; } });
    vi.resetModules();
    await import('../../supabase/functions/notify-leave-email/index.ts');
  });
  afterAll(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const submit = () => handler(new Request('http://test', {
    method: 'POST',
    headers: { Authorization: 'Bearer t' },
    body: JSON.stringify({ leaveId: 'l1', action: 'SUBMITTED' }),
  }));

  it('mails the employee, manager and HR while they are active', async () => {
    db.profiles = [P('emp', 'EMPLOYEE'), P('mgr', 'MANAGER'), P('hr', 'HR')];
    expect((await submit()).status).toBe(200);
    expect(sent.sort()).toEqual(['emp@t.co', 'hr@t.co', 'mgr@t.co']);
  });
  it('skips an offboarded manager, HR and ADMIN', async () => {
    db.profiles = [P('emp', 'EMPLOYEE'), P('mgr', 'MANAGER', 'INACTIVE'), P('hr', 'HR', 'INACTIVE'),
      P('adm', 'ADMIN', 'INACTIVE'), P('hr2', 'HR')];
    expect((await submit()).status).toBe(200);
    expect(sent.sort()).toEqual(['emp@t.co', 'hr2@t.co']);
  });
  it('sends nothing for an offboarded caller or a suspended organization', async () => {
    db.profiles = [P('emp', 'EMPLOYEE', 'INACTIVE'), P('hr', 'HR')];
    expect((await submit()).status).toBe(403);
    db.profiles = [P('emp', 'EMPLOYEE'), P('hr', 'HR')];
    db.orgStatus = 'SUSPENDED';
    expect((await submit()).status).toBe(403);
    expect(sent).toEqual([]);
  });
});
