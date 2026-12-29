import type { Employee, LeaveRequest } from '../types';

// On-screen copy of the rule in supabase/migrations/0061. The database enforces it; this only
// hides actions that it would refuse. Keep the two in step. The database also counts HR and Admins
// who were removed in the last 7 days, which the screen does not know.

function hasOtherApprover(userId: string, employees: Employee[]): boolean {
  return employees.some((e) => e.id !== userId && (e.role === 'ADMIN' || e.role === 'HR') && e.status !== 'INACTIVE');
}

/** Who approved or rejected a request and when, for a labelled field. Null while it is still pending. */
export function leaveDecisionDetail(leave: LeaveRequest): string | null {
  if (leave.status !== 'APPROVED' && leave.status !== 'REJECTED') return null;
  if (!leave.decidedByName) return 'Not recorded';
  const own = leave.decidedBy === leave.employeeId ? ' (own request)' : '';
  const date = leave.decidedAt ? ` on ${new Date(leave.decidedAt).toLocaleDateString()}` : '';
  return `${leave.decidedByName}${own}${date}`;
}

/** The same as a full line of text, for lists. */
export function leaveDecisionLabel(leave: LeaveRequest): string | null {
  const detail = leaveDecisionDetail(leave);
  if (!detail) return null;
  return leave.decidedByName ? `Decided by ${detail}` : 'Decided by: not recorded';
}

/** Whether this HR or Admin user may approve, reject, edit or delete a leave record. */
export function canActOnLeave(leave: LeaveRequest, userId: string, employees: Employee[]): boolean {
  if (leave.employeeId !== userId) return true;
  const waitingForBoss = leave.status === 'PENDING_MANAGER' && !!leave.lineManagerId && leave.lineManagerId !== userId;
  return !waitingForBoss && !hasOtherApprover(userId, employees);
}

/** Whether this HR or Admin user may create a leave record for an employee with any status. */
export function canCreateLeaveFor(employeeId: string, userId: string, employees: Employee[]): boolean {
  if (employeeId !== userId) return true;
  const managerId = employees.find((e) => e.id === userId)?.lineManagerId;
  const hasBoss = !!managerId && managerId !== userId;
  return !hasBoss && !hasOtherApprover(userId, employees);
}
