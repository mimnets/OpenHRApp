// OpenHRApp — Selfie Storage Cleanup Cron
// Schedule: 0 2 * * * (daily 2 AM UTC)
//
// Deletes actual selfie files from Supabase Storage for attendance records
// older than the configured retention period, THEN nulls the DB column.
//
// The SQL-only cron (0009_cron_setup.sql) only nulls the selfie column —
// it cannot delete Storage objects because that requires a service-role
// HTTP call. This Edge Function fills that gap.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { isOwnSelfiePath } from '../_shared/selfiePath.ts';

const SELFIE_BUCKET = 'selfies';
const DEFAULT_RETENTION_DAYS = 30;
// The range that the Super Admin page offers (StorageManagement.tsx).
const MIN_RETENTION_DAYS = 7;
const MAX_RETENTION_DAYS = 90;
const MAX_DELETE_BATCH = 500; // Supabase Storage remove() limit per call

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

Deno.serve(async (req: Request) => {
  // ── Auth guard ────────────────────────────────────────────────────────────
  const cronSecret = Deno.env.get('CRON_SECRET');
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const authHeader = req.headers.get('Authorization') || '';

  // Three valid ways to authenticate:
  // 1. pg_net internal call: Authorization: Bearer <CRON_SECRET> (bypasses Kong)
  // 2. External call with service_role key: Authorization: Bearer <service_role_key>
  // 3. External call with x-cron-secret header (when passing anon key to Kong)
  const cronHeader = req.headers.get('x-cron-secret');
  const isCronSecret = cronSecret && (authHeader === `Bearer ${cronSecret}` || cronHeader === cronSecret);
  const isServiceRole = serviceRoleKey && authHeader === `Bearer ${serviceRoleKey}`;

  if (!isCronSecret && !isServiceRole) {
    return jsonResponse(401, { success: false, message: 'Unauthorized' });
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const admin = createClient(supabaseUrl, serviceKey);

  console.log('[cron-selfie-storage-cleanup] Starting selfie storage cleanup...');

  try {
    // ── Read retention setting ────────────────────────────────────────────
    // Only the platform row counts. Organizations can store settings too, and theirs must not
    // decide about everyone's photos. When the setting cannot be read, nothing is deleted.
    let retentionDays = DEFAULT_RETENTION_DAYS;
    const { data: setting, error: settingError } = await admin
      .from('settings')
      .select('value')
      .eq('key', 'selfie_retention_days')
      .is('organization_id', null)
      .maybeSingle();
    if (settingError) throw new Error(`Could not read the retention setting: ${settingError.message}`);
    if (setting?.value) {
      const parsed = parseInt(String(setting.value), 10);
      if (!isNaN(parsed)) retentionDays = Math.min(Math.max(parsed, MIN_RETENTION_DAYS), MAX_RETENTION_DAYS);
    }

    // ── Calculate cutoff date ──────────────────────────────────────────────
    const cutoffDate = new Date();
    cutoffDate.setUTCHours(0, 0, 0, 0);
    cutoffDate.setDate(cutoffDate.getDate() - retentionDays);
    const cutoffStr = cutoffDate.toISOString().split('T')[0];

    console.log(`[cron-selfie-storage-cleanup] Retention: ${retentionDays} days — cleaning selfies older than ${cutoffStr}`);

    // ── Fetch records with selfies older than cutoff ───────────────────────
    // Process in batches to handle large datasets
    let totalCleaned = 0;
    let totalErrors = 0;
    let totalStorageDeleted = 0;
    let hasMore = true;
    let page = 0;
    let kept = 0; // records whose photo could not be deleted keep their path for the next run
    const pageSize = 500;

    while (hasMore) {
      const { data: records, error: fetchError } = await admin
        .from('attendance')
        .select('id, selfie')
        .lt('date', cutoffStr)
        .not('selfie', 'is', null)
        .order('date', { ascending: true })
        .range(kept, kept + pageSize - 1);

      if (fetchError) {
        console.error('[cron-selfie-storage-cleanup] Fetch error:', fetchError);
        break;
      }

      if (!records || records.length === 0) {
        hasMore = false;
        break;
      }

      console.log(`[cron-selfie-storage-cleanup] Processing batch ${page + 1}: ${records.length} records`);

      // ── Collect unique selfie paths ────────────────────────────────────
      const paths: string[] = [];
      const recordIds: string[] = [];
      const recordOfPath = new Map<string, string>();
      const failedIds = new Set<string>();

      for (const r of records) {
        if (r.selfie && typeof r.selfie === 'string' && r.selfie.trim()) {
          if (isOwnSelfiePath(r.id, r.selfie)) {
            paths.push(r.selfie.trim());
            recordOfPath.set(r.selfie.trim(), r.id);
          } else console.warn(`[cron-selfie-storage-cleanup] Record ${r.id} points to another record's photo, which was kept`);
          recordIds.push(r.id);
        }
      }

      // ── Delete from Supabase Storage ────────────────────────────────────
      if (paths.length > 0) {
        // Supabase Storage remove() accepts up to 1000 paths per call,
        // but we chunk at MAX_DELETE_BATCH for safety.
        for (let i = 0; i < paths.length; i += MAX_DELETE_BATCH) {
          const chunk = paths.slice(i, i + MAX_DELETE_BATCH);
          try {
            const { data: delResult, error: delError } = await admin.storage
              .from(SELFIE_BUCKET)
              .remove(chunk);

            if (delError) {
              console.error(`[cron-selfie-storage-cleanup] Storage delete error (chunk ${i}):`, delError.message);
              totalErrors += chunk.length;
              chunk.forEach(path => failedIds.add(recordOfPath.get(path)!));
            } else {
              const deleted = delResult?.filter(d => d.error == null).length ?? chunk.length;
              totalStorageDeleted += deleted;
              if (delResult) {
                const failedInBatch = delResult.filter(d => d.error != null).length;
                totalErrors += failedInBatch;
              }
            }
          } catch (e: any) {
            console.error(`[cron-selfie-storage-cleanup] Storage delete exception (chunk ${i}):`, e?.message || e);
            totalErrors += chunk.length;
            chunk.forEach(path => failedIds.add(recordOfPath.get(path)!));
          }
        }
      }

      // ── Null the selfie column in DB ────────────────────────────────────
      const cleanedIds = recordIds.filter(id => !failedIds.has(id));
      kept += records.length - cleanedIds.length;
      if (cleanedIds.length > 0) {
        for (let i = 0; i < cleanedIds.length; i += 100) {
          const idChunk = cleanedIds.slice(i, i + 100);
          try {
            const { error: updateError } = await admin
              .from('attendance')
              .update({ selfie: null, updated: new Date().toISOString() })
              .in('id', idChunk);

            if (updateError) {
              console.error('[cron-selfie-storage-cleanup] DB update error:', updateError.message);
              totalErrors += idChunk.length;
              kept += idChunk.length;
            } else {
              totalCleaned += idChunk.length;
            }
          } catch (e: any) {
            console.error('[cron-selfie-storage-cleanup] DB update exception:', e?.message || e);
            totalErrors += idChunk.length;
            kept += idChunk.length;
          }
        }
      }

      page++;
      if (records.length < pageSize) hasMore = false;
    }

    // ── Log cleanup results ──────────────────────────────────────────────
    const logData = {
      lastRun: new Date().toISOString(),
      recordsCleaned: totalCleaned,
      storageFilesDeleted: totalStorageDeleted,
      errors: totalErrors,
      retentionDays,
      cutoffDate: cutoffStr,
    };

    try {
      const { data: existing, error: findError } = await admin
        .from('settings')
        .select('id')
        .eq('key', 'selfie_cleanup_log')
        .is('organization_id', null)
        .maybeSingle();
      if (findError) throw findError;

      const { error: saveError } = existing
        ? await admin
          .from('settings')
          .update({ value: JSON.stringify(logData), updated: new Date().toISOString() })
          .eq('id', existing.id)
        : await admin.from('settings').insert({
          organization_id: null,
          key: 'selfie_cleanup_log',
          value: JSON.stringify(logData),
        });
      if (saveError) throw saveError;
    } catch (logErr: any) {
      console.warn('[cron-selfie-storage-cleanup] Could not persist cleanup log:', logErr?.message || logErr);
    }

    console.log(`[cron-selfie-storage-cleanup] Done. DB cleaned=${totalCleaned} storage_deleted=${totalStorageDeleted} errors=${totalErrors}`);
    return jsonResponse(200, {
      success: true,
      retentionDays,
      recordsCleaned: totalCleaned,
      storageFilesDeleted: totalStorageDeleted,
      errors: totalErrors,
    });

  } catch (err: any) {
    console.error('[cron-selfie-storage-cleanup] Fatal error:', err?.message || err);
    return jsonResponse(500, { success: false, message: err?.message || 'Internal error' });
  }
});
