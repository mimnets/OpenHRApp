// Who may create, remove or verify which employee account.
//
// The employee functions write with the service role, which skips row level security and the
// profile trigger, so these rules must be checked in the functions themselves. They match what
// protect_profile_fields (migration 0056) enforces for direct writes.
//
// No Deno APIs here, so the rules can be unit tested (src/test/employeeAccess.test.ts).

export interface AccessProfile {
  role: string;
  organization_id: string | null;
}

export interface Denial {
  status: number;
  message: string;
}

/** Roles an organization may give out. SUPER_ADMIN is never one of them. */
const ASSIGNABLE_ROLES = ['EMPLOYEE', 'TEAM_LEAD', 'MANAGER', 'MANAGEMENT', 'HR', 'ADMIN'];

/** Returns why the caller may not create an account with this role, or null if they may. */
export function denyRoleAssignment(callerRole: string, role: string): Denial | null {
  if (!ASSIGNABLE_ROLES.includes(role)) {
    return { status: 400, message: 'This role cannot be assigned' };
  }
  if (role === 'ADMIN' && callerRole !== 'ADMIN' && callerRole !== 'SUPER_ADMIN') {
    return { status: 403, message: 'Only an ADMIN can create another ADMIN' };
  }
  return null;
}

/**
 * Returns why the caller may not act on this account, or null if they may.
 * Set removesAccess for actions that delete or lock the account.
 */
export function denyTargetAccess(
  caller: AccessProfile,
  target: AccessProfile,
  opts: { removesAccess: boolean },
): Denial | null {
  if (caller.role === 'SUPER_ADMIN') return null;
  // Two missing organizations are not "the same organization".
  if (!caller.organization_id) {
    return { status: 403, message: 'Your account does not belong to an organization' };
  }
  if (target.organization_id !== caller.organization_id) {
    return { status: 403, message: 'This employee belongs to another organization' };
  }
  if (target.role === 'SUPER_ADMIN') {
    return { status: 403, message: 'Only a Super Admin can manage a Super Admin account' };
  }
  if (opts.removesAccess && target.role === 'ADMIN' && caller.role !== 'ADMIN') {
    return { status: 403, message: 'Only an ADMIN can remove another ADMIN' };
  }
  return null;
}

/**
 * Returns why this caller may not use the service at all, or null if they may: offboarded
 * accounts and members of a suspended organization. Call it with a service-role client, which
 * skips the row policies that enforce the same rule (migration 0057).
 */
export async function denyBlockedCaller(
  // deno-lint-ignore no-explicit-any
  adminClient: any,
  caller: AccessProfile & { status?: string | null },
): Promise<Denial | null> {
  if (caller.status === 'INACTIVE') {
    return { status: 403, message: 'Your account has been deactivated' };
  }
  if (caller.role === 'SUPER_ADMIN' || !caller.organization_id) return null;

  const { data: org, error } = await adminClient
    .from('organizations')
    .select('subscription_status')
    .eq('id', caller.organization_id)
    .maybeSingle();
  if (error || !org) {
    return { status: 500, message: 'Could not check your organization. Please try again.' };
  }
  if (org.subscription_status === 'SUSPENDED') {
    return { status: 403, message: 'Your organization is suspended' };
  }
  return null;
}

/**
 * Client options for writes that a signed-in person asked for. The audit trail reads this header
 * and names that person (migration 0063). The database trusts it only from the service role.
 */
export const actingFor = (callerId: string) => ({ global: { headers: { 'x-actor-id': callerId } } });
