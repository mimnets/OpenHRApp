import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { denyRoleAssignment, denyTargetAccess } from '../../supabase/functions/_shared/employeeAccess';

/**
 * Guards who may create, delete, offboard or verify an employee account. The second half runs
 * the real Edge Function handlers against a fake Supabase client, because a correct rule that a
 * function does not call (or calls too late) protects nothing.
 */

const ORG = 'org-1';
const P = (role: string, organization_id: string | null = ORG) => ({ role, organization_id });

describe('denyRoleAssignment', () => {
  it.each(['ADMIN', 'HR', 'SUPER_ADMIN'])('never lets %s assign SUPER_ADMIN', caller => {
    expect(denyRoleAssignment(caller, 'SUPER_ADMIN')?.status).toBe(400);
  });
  it('refuses unknown roles', () => {
    expect(denyRoleAssignment('ADMIN', 'OWNER')?.status).toBe(400);
    expect(denyRoleAssignment('ADMIN', '')?.status).toBe(400);
  });
  it('lets only ADMIN and SUPER_ADMIN assign ADMIN', () => {
    expect(denyRoleAssignment('HR', 'ADMIN')?.status).toBe(403);
    expect(denyRoleAssignment('ADMIN', 'ADMIN')).toBeNull();
    expect(denyRoleAssignment('SUPER_ADMIN', 'ADMIN')).toBeNull();
  });
  it.each(['EMPLOYEE', 'TEAM_LEAD', 'MANAGER', 'MANAGEMENT', 'HR'])('lets HR assign %s', role => {
    expect(denyRoleAssignment('HR', role)).toBeNull();
  });
});

describe('denyTargetAccess', () => {
  const remove = { removesAccess: true };
  const keep = { removesAccess: false };

  it('does not treat two missing organizations as the same one', () => {
    expect(denyTargetAccess(P('ADMIN', null), P('EMPLOYEE', null), remove)?.status).toBe(403);
    expect(denyTargetAccess(P('ADMIN', null), P('SUPER_ADMIN', null), keep)?.status).toBe(403);
  });
  it('refuses another organization', () => {
    expect(denyTargetAccess(P('ADMIN'), P('EMPLOYEE', 'org-2'), keep)?.status).toBe(403);
  });
  it('protects a SUPER_ADMIN inside the same organization', () => {
    expect(denyTargetAccess(P('ADMIN'), P('SUPER_ADMIN'), keep)?.status).toBe(403);
  });
  it('stops HR from removing an ADMIN, but not from other actions', () => {
    expect(denyTargetAccess(P('HR'), P('ADMIN'), remove)?.status).toBe(403);
    expect(denyTargetAccess(P('HR'), P('ADMIN'), keep)).toBeNull();
    expect(denyTargetAccess(P('HR'), P('EMPLOYEE'), remove)).toBeNull();
  });
  it('lets ADMIN remove an ADMIN and SUPER_ADMIN act anywhere', () => {
    expect(denyTargetAccess(P('ADMIN'), P('ADMIN'), remove)).toBeNull();
    expect(denyTargetAccess(P('SUPER_ADMIN', null), P('ADMIN'), remove)).toBeNull();
  });
});

// ── the real handlers ───────────────────────────────────────────────────────────────────────

type Profile = { id: string; role: string; organization_id: string | null; status: string };

const db = vi.hoisted(() => ({
  profiles: [] as Profile[],
  callerId: 'caller',
  countFails: false,
  orgStatus: 'ACTIVE' as string | null,
  isDemo: false,
  events: [] as Record<string, string>[],
  resend: vi.fn(),
  createUser: vi.fn(),
  deleteUser: vi.fn(),
  upsert: vi.fn(),
  update: vi.fn(),
  audit: [] as unknown[],
  headers: undefined as Record<string, string> | undefined,
}));

vi.mock('https://esm.sh/@supabase/supabase-js@2', () => {
  const query = (counting: boolean) => {
    let rows = [...db.profiles];
    const q: any = {
      eq: (col: keyof Profile, v: unknown) => { rows = rows.filter(r => r[col] === v); return q; },
      neq: (col: keyof Profile, v: unknown) => { rows = rows.filter(r => r[col] !== v); return q; },
      limit: () => q,
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      single: async () => ({ data: rows[0] ?? null, error: rows[0] ? null : { message: 'none' } }),
      then: (done: (v: unknown) => void) =>
        done(counting && db.countFails ? { count: null, error: { message: 'down' } } : { count: rows.length, error: null }),
    };
    return q;
  };
  // Enough of email_events for claimEmailEvent and releaseEmailEvent.
  const events = {
    select: () => {
      let prefix = '';
      let rows = db.events;
      const q: any = {
        eq: (c: string, v: string) => { rows = rows.filter(e => e[c] === v); return q; },
        like: (_c: string, v: string) => { prefix = v.replace(/%$/, ''); return q; },
        gte: async () => ({ count: rows.filter(e => e.event_key.startsWith(prefix)).length, error: null }),
      };
      return q;
    },
    insert: async (row: Record<string, string>) => { db.events.push(row); return { error: null }; },
    delete: () => ({ eq: async (_c: string, key: string) => { db.events = db.events.filter(e => e.event_key !== key); } }),
  };
  // The audit entry that delete-employee completes: update().in().eq().eq().is()
  const auditLogs = {
    update: (values: unknown) => {
      const q: any = { in: () => q, eq: () => q, is: async () => { db.audit.push(values); return { error: null }; } };
      return q;
    },
  };
  return {
    createClient: (_url: string, _key: string, options?: any) => { db.headers = options?.global?.headers; return ({
      auth: {
        getUser: async () => ({ data: { user: { id: db.callerId } }, error: null }),
        resend: db.resend,
        admin: { createUser: db.createUser, deleteUser: db.deleteUser },
      },
      from: (table: string) => table === 'email_events' ? events : table === 'audit_logs' ? auditLogs : table === 'organizations' ? {
        select: () => ({ eq: () => ({ maybeSingle: async () => ({
          data: db.orgStatus ? { subscription_status: db.orgStatus, is_demo: db.isDemo } : null, error: null,
        }) }) }),
      } : ({
        select: (_cols: string, opts?: { count?: string }) => query(!!opts?.count),
        upsert: db.upsert,
        update: (values: unknown) => ({ eq: async (_c: string, id: string) => db.update(id, values) }),
      }),
    }); },
  };
});

type Handler = (req: Request) => Promise<Response>;

async function load(name: string): Promise<Handler> {
  let handler: Handler | undefined;
  vi.stubGlobal('Deno', { env: { get: () => 'http://test' }, serve: (h: Handler) => { handler = h; } });
  vi.resetModules();
  await import(`../../supabase/functions/${name}/index.ts`);
  return handler!;
}

const post = (body: unknown) => new Request('http://test', {
  method: 'POST',
  headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const person = (id: string, role: string, o: Partial<Profile> = {}): Profile =>
  ({ id, role, organization_id: ORG, status: 'ACTIVE', ...o });

describe('employee Edge Functions', () => {
  const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db.countFails = false;
    db.orgStatus = 'ACTIVE';
    db.isDemo = false;
    db.events = [];
    db.audit = [];
    db.createUser.mockResolvedValue({ data: { user: { id: 'new' } }, error: null });
    db.deleteUser.mockResolvedValue({ error: null });
    db.upsert.mockResolvedValue({ error: null });
    db.update.mockResolvedValue({ error: null });
  });
  afterAll(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  const create = async (caller: Profile, role: string) => {
    db.profiles = [caller];
    const form = new Map([['email', 'a@b.co'], ['password', 'password1'], ['name', 'A'], ['role', role]]);
    const req = {
      method: 'POST',
      headers: new Headers({ Authorization: 'Bearer t' }),
      formData: async () => form,
    } as unknown as Request;
    return (await load('create-employee'))(req);
  };

  it.each(['delete-employee', 'admin-offboard-employee', 'admin-verify-employee'])('%s tells the audit trail who asked', async name => {
    db.profiles = [person('caller', 'HR'), person('target', 'EMPLOYEE')];
    expect((await (await load(name))(post({ userId: 'target' }))).status).toBe(200);
    expect(db.headers).toEqual({ 'x-actor-id': 'caller' });
    expect(db.audit).toEqual(name === 'delete-employee'
      ? [{ actor_id: 'caller', actor_role: 'HR', actor_org_id: ORG }] : []);
  });

  it.each([['ADMIN', 'super_admin'], ['HR', 'ADMIN']])(
    'create-employee: %s cannot create %s, and no login is left behind', async (caller, role) => {
      const res = await create(person('caller', caller), role);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(db.createUser).not.toHaveBeenCalled();
      expect(db.upsert).not.toHaveBeenCalled();
    });
  it('create-employee: refuses a caller without an organization', async () => {
    expect((await create(person('caller', 'ADMIN', { organization_id: null }), 'EMPLOYEE')).status).toBe(403);
    expect(db.createUser).not.toHaveBeenCalled();
  });
  it('create-employee: HR can still create an employee', async () => {
    expect((await create(person('caller', 'HR'), 'EMPLOYEE')).status).toBe(200);
    expect(db.upsert.mock.calls[0][0]).toMatchObject({ role: 'EMPLOYEE', organization_id: ORG });
    expect(db.resend).toHaveBeenCalledTimes(1);
  });
  it('create-employee: creates nothing in the live demo', async () => {
    db.isDemo = true;
    expect((await create(person('caller', 'ADMIN'), 'EMPLOYEE')).status).toBe(403);
    expect(db.createUser).not.toHaveBeenCalled();
  });
  it('create-employee: sends no mail when the profile is refused', async () => {
    db.upsert.mockResolvedValue({ error: { message: 'bad line manager' } });
    expect((await create(person('caller', 'ADMIN'), 'EMPLOYEE')).status).toBe(400);
    expect(db.deleteUser).toHaveBeenCalledWith('new');
    expect(db.resend).not.toHaveBeenCalled();
  });
  it('create-employee: limits how often the same address is mailed', async () => {
    for (let i = 0; i < 5; i++) expect((await create(person('caller', 'ADMIN'), 'EMPLOYEE')).status).toBe(200);
    expect(db.resend).toHaveBeenCalledTimes(3);
  });
  it('create-employee: allows 100 new employees per organization and hour', async () => {
    db.events = Array.from({ length: 99 }, (_, i) => ({ event_key: `create-employee:${i}`, organization_id: ORG, caller_id: 'someone' }));
    expect((await create(person('caller', 'ADMIN'), 'EMPLOYEE')).status).toBe(200);
    expect((await create(person('caller', 'ADMIN'), 'EMPLOYEE')).status).toBe(429);
    expect(db.createUser).toHaveBeenCalledTimes(1);
    expect(db.events.filter(e => e.event_key.startsWith('create-employee-failed:'))).toEqual([]);
    expect((await create(person('caller', 'ADMIN', { organization_id: 'other' }), 'EMPLOYEE')).status).toBe(200);
  });
  it('create-employee: does not repeat the reason of a failure, and limits failures', async () => {
    db.createUser.mockResolvedValue({ data: { user: null }, error: { message: 'User already registered' } });
    const first = await create(person('caller', 'ADMIN'), 'EMPLOYEE');
    expect(first.status).toBe(400);
    expect((await first.json()).message).not.toMatch(/registered|exists/i);
    for (let i = 0; i < 9; i++) await create(person('caller', 'ADMIN'), 'EMPLOYEE');
    expect((await create(person('caller', 'ADMIN'), 'EMPLOYEE')).status).toBe(429);
    expect(db.createUser).toHaveBeenCalledTimes(10);
  });

  const act = async (fn: string, profiles: Profile[], body: object = {}) => {
    db.profiles = profiles;
    return (await load(fn))(post({ userId: 'target', ...body }));
  };

  describe.each([
    ['delete-employee', () => db.deleteUser],
    ['admin-offboard-employee', () => db.update],
  ])('%s', (fn, effect) => {
    it('refuses HR on an ADMIN', async () => {
      const res = await act(fn, [person('caller', 'HR'), person('target', 'ADMIN'), person('x', 'ADMIN')]);
      expect(res.status).toBe(403);
      expect(effect()).not.toHaveBeenCalled();
    });
    it('refuses a caller and SUPER_ADMIN target that both have no organization', async () => {
      const none = { organization_id: null };
      const res = await act(fn, [person('caller', 'ADMIN', none), person('target', 'SUPER_ADMIN', none)]);
      expect(res.status).toBe(403);
      expect(effect()).not.toHaveBeenCalled();
    });
    it('does not count an offboarded admin as a remaining admin', async () => {
      const res = await act(fn, [
        person('caller', 'SUPER_ADMIN', { organization_id: null }),
        person('target', 'ADMIN'),
        person('old', 'ADMIN', { status: 'INACTIVE' }),
      ]);
      expect(res.status).toBe(400);
      expect(effect()).not.toHaveBeenCalled();
    });
    it('stops when the remaining admins cannot be counted', async () => {
      db.countFails = true;
      const res = await act(fn, [person('caller', 'ADMIN'), person('target', 'ADMIN')]);
      expect(res.status).toBe(500);
      expect(effect()).not.toHaveBeenCalled();
    });
    it('still works for ADMIN on ADMIN and HR on an employee', async () => {
      expect((await act(fn, [person('caller', 'ADMIN'), person('target', 'ADMIN')])).status).toBe(200);
      expect((await act(fn, [person('caller', 'HR'), person('target', 'EMPLOYEE')])).status).toBe(200);
      expect(effect()).toHaveBeenCalledTimes(2);
    });
  });

  describe.each(['delete-employee', 'admin-offboard-employee', 'admin-verify-employee'])('%s', fn => {
    it('refuses an offboarded caller', async () => {
      const res = await act(fn, [person('caller', 'ADMIN', { status: 'INACTIVE' }), person('target', 'EMPLOYEE')]);
      expect(res.status).toBe(403);
    });
    it('refuses a suspended organization, and stops when its status is unknown', async () => {
      const people = [person('caller', 'ADMIN'), person('target', 'EMPLOYEE')];
      db.orgStatus = 'SUSPENDED';
      expect((await act(fn, people)).status).toBe(403);
      db.orgStatus = null;
      expect((await act(fn, people)).status).toBe(500);
      expect(db.deleteUser).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
  it('create-employee: refuses an offboarded caller and a suspended organization', async () => {
    expect((await create(person('caller', 'ADMIN', { status: 'INACTIVE' }), 'EMPLOYEE')).status).toBe(403);
    db.orgStatus = 'SUSPENDED';
    expect((await create(person('caller', 'ADMIN'), 'EMPLOYEE')).status).toBe(403);
    expect(db.createUser).not.toHaveBeenCalled();
  });

  it('admin-verify-employee: refuses a SUPER_ADMIN target and allows an employee', async () => {
    expect((await act('admin-verify-employee', [person('caller', 'ADMIN'), person('target', 'SUPER_ADMIN')])).status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await act('admin-verify-employee', [person('caller', 'HR'), person('target', 'EMPLOYEE')])).status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
