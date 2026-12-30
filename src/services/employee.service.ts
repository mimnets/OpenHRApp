
import { supabase, isSupabaseConfigured, getSupabaseStorageUrl } from './supabase';
import { apiClient, dedupe, resolveOrgId } from './api.client';
import { Employee } from '../types';

let cachedEmployees: Employee[] | null = null;
let empCacheTimestamp = 0;
const EMP_CACHE_TTL = 2 * 60 * 1000;

const SUPABASE_FUNCTIONS_URL = import.meta.env.VITE_SUPABASE_URL
  ? `${import.meta.env.VITE_SUPABASE_URL}/functions/v1`
  : null;

/** Fields that only the person, ADMIN/HR and Super Admins can read (migration 0062). */
export const PROFILE_WITH_PRIVATE = '*, profile_private(salary, mobile, emergency_contact, location)';

/** The private fields of a profile row. Empty when the reader may not see them. */
export function privateFields(r: any): { mobile: string; emergencyContact: string; salary: number; location: string } {
  const p = (Array.isArray(r.profile_private) ? r.profile_private[0] : r.profile_private) || {};
  return {
    mobile: p.mobile || '',
    emergencyContact: p.emergency_contact || '',
    salary: p.salary || 0,
    location: p.location || '',
  };
}

function mapProfileToEmployee(r: any): Employee {
  return {
    id: r.id,
    employeeId: r.employee_id || '',
    lineManagerId: r.line_manager_id || undefined,
    teamId: r.team_id || undefined,
    shiftId: r.shift_id || undefined,
    organizationId: r.organization_id,
    name: r.name || 'No Name',
    email: r.email || r.work_email || '',
    role: (r.role || 'EMPLOYEE').toUpperCase(),
    department: r.department || 'Unassigned',
    designation: r.designation || 'Staff',
    avatar: r.avatar ? getSupabaseStorageUrl('avatars', r.avatar) : undefined,
    joiningDate: r.joining_date || '',
    ...privateFields(r),
    status: r.status || 'ACTIVE',
    employmentType: r.employment_type || 'PERMANENT',
    workType: r.work_type || 'OFFICE',
    verified: !!r.verified,
  } as any;
}

export const employeeService = {
  clearCache() {
    cachedEmployees = null;
    empCacheTimestamp = 0;
  },

  async getEmployees(): Promise<Employee[]> {
    if (cachedEmployees && Date.now() - empCacheTimestamp < EMP_CACHE_TTL) return cachedEmployees;

    const orgId = await resolveOrgId();
    return dedupe(`employees:${orgId ?? 'none'}`, async () => {
      if (!isSupabaseConfigured()) {
        console.warn('[EmployeeService] Supabase not configured');
        return [];
      }
      try {
        let query = supabase
          .from('profiles')
          .select(PROFILE_WITH_PRIVATE)
          .order('created', { ascending: false });

        if (orgId) query = query.eq('organization_id', orgId);

        const { data, error } = await query;
        if (error) throw error;

        console.log(`[EmployeeService] Fetched ${data?.length ?? 0} employees`);
        const result = (data ?? []).map(mapProfileToEmployee);
        cachedEmployees = result;
        empCacheTimestamp = Date.now();
        return result;
      } catch (e: any) {
        console.error('[EmployeeService] Failed to fetch employees:', e?.message || e);
        return [];
      }
    });
  },

  async addEmployee(emp: Partial<Employee>) {
    if (!isSupabaseConfigured() || !SUPABASE_FUNCTIONS_URL) return;

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Not authenticated');

    const formData = new FormData();
    if (emp.email)       formData.append('email', emp.email);
    if ((emp as any).password) formData.append('password', (emp as any).password);
    if (emp.name)        formData.append('name', emp.name);
    if (emp.role)        formData.append('role', emp.role.toUpperCase());
    if (emp.department)  formData.append('department', emp.department);
    if (emp.designation) formData.append('designation', emp.designation);
    if (emp.employeeId)  formData.append('employeeId', emp.employeeId);
    if (emp.lineManagerId) formData.append('lineManagerId', emp.lineManagerId);
    if (emp.teamId)      formData.append('teamId', emp.teamId);
    if (emp.shiftId)     formData.append('shiftId', emp.shiftId);
    if (emp.mobile)      formData.append('mobile', emp.mobile);
    if (emp.joiningDate) formData.append('joiningDate', emp.joiningDate);

    // Avatar: data URL → Blob
    if (emp.avatar && typeof emp.avatar === 'string' && emp.avatar.startsWith('data:')) {
      const blob = await (await fetch(emp.avatar)).blob();
      formData.append('avatar', blob, 'avatar.webp');
    }

    const res = await fetch(`${SUPABASE_FUNCTIONS_URL}/create-employee`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.access_token}` },
      body: formData,
    });

    const json = await res.json();
    if (!res.ok) throw new Error(json.message || 'Failed to create employee');

    employeeService.clearCache();
    apiClient.notify();
  },

  async updateProfile(id: string, updates: Partial<Employee> | any) {
    if (!isSupabaseConfigured()) return;

    const payload: any = {};
    if (updates.name !== undefined)        payload.name = updates.name;
    if (updates.role !== undefined)        payload.role = updates.role.toUpperCase();
    if (updates.department !== undefined)  payload.department = updates.department;
    if (updates.designation !== undefined) payload.designation = updates.designation;
    if (updates.employeeId !== undefined)  payload.employee_id = updates.employeeId;
    if (updates.joiningDate !== undefined) payload.joining_date = updates.joiningDate;
    if (updates.employmentType !== undefined) payload.employment_type = updates.employmentType;
    if (updates.workType !== undefined)    payload.work_type = updates.workType;

    const privatePayload: any = {};
    if (updates.mobile !== undefined)      privatePayload.mobile = updates.mobile || null;
    if (updates.salary !== undefined)      privatePayload.salary = updates.salary || null;
    if (updates.location !== undefined)    privatePayload.location = updates.location || null;
    if (updates.emergencyContact !== undefined) privatePayload.emergency_contact = updates.emergencyContact || null;

    const lmId = updates.lineManagerId ?? updates.line_manager_id;
    if (lmId !== undefined) payload.line_manager_id = lmId === '' ? null : lmId;

    const tId = updates.teamId ?? updates.team_id;
    if (tId !== undefined) payload.team_id = tId === '' ? null : tId;

    const sId = updates.shiftId ?? updates.shift_id;
    if (sId !== undefined) payload.shift_id = sId === '' ? null : sId;

    // Avatar upload to storage
    if (updates.avatar && typeof updates.avatar === 'string' && updates.avatar.startsWith('data:')) {
      try {
        const blob = await (await fetch(updates.avatar)).blob();
        const path = `${id}/avatar.webp`;
        const { error: uploadErr } = await supabase.storage
          .from('avatars')
          .upload(path, blob, { upsert: true, contentType: 'image/webp' });
        if (!uploadErr) payload.avatar = path;
      } catch (e) {
        console.warn('[EmployeeService] Avatar upload failed:', e);
      }
    }

    // Self-service password change via supabase.auth.updateUser.
    // Only works for the currently authenticated user changing their own password.
    if (updates.password) {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user?.email) {
        throw new Error('No active session. Please log in again.');
      }

      // Verify current password before allowing change
      if (updates.oldPassword) {
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email: session.user.email,
          password: updates.oldPassword,
        });
        if (signInError) {
          throw new Error('Current password is incorrect.');
        }
      }

      const { error: updateError } = await supabase.auth.updateUser({
        password: updates.password,
      });
      if (updateError) throw updateError;
    }

    console.log('[EmployeeService] Updating profile:', id, Object.keys(payload));
    const { error } = await supabase.from('profiles').update(payload).eq('id', id);
    if (error) throw error;

    if (Object.keys(privatePayload).length > 0) {
      const { error: privateError } = await supabase
        .from('profile_private')
        .upsert({ id, organization_id: apiClient.getOrganizationId(), ...privatePayload });
      if (privateError) throw privateError;
    }

    employeeService.clearCache();
    apiClient.notify();
  },

  async deleteEmployee(id: string) {
    if (!isSupabaseConfigured() || !SUPABASE_FUNCTIONS_URL) return;

    // Use the Edge Function so the auth.users record is also deleted.
    // The client-side profiles.delete() only removes the profiles row;
    // the FK cascade only works auth→profiles, not profiles→auth.
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Not authenticated');

    const res = await fetch(`${SUPABASE_FUNCTIONS_URL}/delete-employee`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: id }),
    });

    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.message || 'Failed to delete employee');

    employeeService.clearCache();
    apiClient.notify();
  },

  async offboardEmployee(id: string) {
    if (!isSupabaseConfigured() || !SUPABASE_FUNCTIONS_URL) return;

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Not authenticated');

    const res = await fetch(`${SUPABASE_FUNCTIONS_URL}/admin-offboard-employee`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: id, action: 'offboard' }),
    });

    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.message || 'Failed to offboard employee');

    employeeService.clearCache();
    apiClient.notify();
  },

  async reactivateEmployee(id: string) {
    if (!isSupabaseConfigured() || !SUPABASE_FUNCTIONS_URL) return;

    const { data: { session } } = await supabase.auth.getSession();
    if (!session) throw new Error('Not authenticated');

    const res = await fetch(`${SUPABASE_FUNCTIONS_URL}/admin-offboard-employee`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ userId: id, action: 'reactivate' }),
    });

    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.message || 'Failed to reactivate employee');

    employeeService.clearCache();
    apiClient.notify();
  },
};
