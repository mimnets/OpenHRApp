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
