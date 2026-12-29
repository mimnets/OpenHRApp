// OpenHRApp — Super Admin Push Broadcast
// Endpoint: POST /functions/v1/admin-send-push
//
// Body: { title, body, url?, icon?, targetType: 'ALL'|'ORG'|'ROLE'|'USER',
//         targetValue?: string, previewOnly?: boolean }
//
// Auth: Bearer <user JWT>. User must have role SUPER_ADMIN in profiles.
// Returns: { recipientCount, deliveredCount, failedCount, staleCleaned, broadcastId }
// previewOnly=true → recipient count only, no send, no broadcasts row.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { isPushEndpoint, sendWebPush, type PushSubscription } from '../_shared/webPush.ts';

const PARALLEL_SENDS = 20;

interface RequestBody {
  title?: string;
  body?: string;
  url?: string;
  icon?: string;
  targetType?: 'ALL' | 'ORG' | 'ROLE' | 'USER';
  targetValue?: string;
  previewOnly?: boolean;
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

Deno.serve(async (req: Request) => {
  try {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse(405, { success: false, message: 'Method not allowed' });
  }

  const authHeader = req.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) {
    return jsonResponse(401, { success: false, message: 'Missing bearer token' });
  }
  const userJwt = authHeader.slice(7);

  const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

  // Verify JWT + load role from profiles
  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${userJwt}` } },
  });
  const { data: { user }, error: authErr } = await userClient.auth.getUser();
  if (authErr || !user) {
    return jsonResponse(401, { success: false, message: 'Invalid token' });
  }

  const admin = createClient(supabaseUrl, serviceKey);
  const { data: profile } = await admin
    .from('profiles')
    .select('id, role, name')
    .eq('id', user.id)
    .maybeSingle();

  if (!profile || profile.role !== 'SUPER_ADMIN') {
    return jsonResponse(403, { success: false, message: 'SUPER_ADMIN role required' });
  }

  let body: RequestBody;
  try {
    body = await req.json();
  } catch {
    return jsonResponse(400, { success: false, message: 'Invalid JSON' });
  }

  const {
    title, body: msgBody, url, icon, targetType,
    targetValue, previewOnly = false,
  } = body;

  if (!targetType || !['ALL', 'ORG', 'ROLE', 'USER'].includes(targetType)) {
    return jsonResponse(400, { success: false, message: 'Invalid targetType' });
  }
  if (!previewOnly) {
    if (!title || !msgBody) {
      return jsonResponse(400, { success: false, message: 'title and body required' });
    }
    if (title.length > 100) {
      return jsonResponse(400, { success: false, message: 'title max 100 chars' });
    }
    if (msgBody.length > 300) {
      return jsonResponse(400, { success: false, message: 'body max 300 chars' });
    }
  }
  if ((targetType === 'ORG' || targetType === 'USER') && !targetValue) {
    return jsonResponse(400, { success: false, message: 'targetValue required for ORG/USER' });
  }
  if (targetType === 'ROLE' && !targetValue) {
    return jsonResponse(400, { success: false, message: 'targetValue (role) required' });
  }

  // Build subscription query based on target
  let subs: PushSubscription[] = [];
  if (targetType === 'ALL') {
    const { data } = await admin
      .from('push_subscriptions')
      .select('id, user_id, endpoint, p256dh, auth');
    subs = (data ?? []) as PushSubscription[];
  } else if (targetType === 'ORG') {
    const { data } = await admin
      .from('push_subscriptions')
      .select('id, user_id, endpoint, p256dh, auth')
      .eq('organization_id', targetValue!);
    subs = (data ?? []) as PushSubscription[];
  } else if (targetType === 'USER') {
    const { data } = await admin
      .from('push_subscriptions')
      .select('id, user_id, endpoint, p256dh, auth')
      .eq('user_id', targetValue!);
    subs = (data ?? []) as PushSubscription[];
  } else if (targetType === 'ROLE') {
    // join via profiles role
    const { data: roleProfiles } = await admin
      .from('profiles')
      .select('id')
      .eq('role', targetValue!);
    const userIds = (roleProfiles ?? []).map((r: { id: string }) => r.id);
    if (userIds.length === 0) {
      subs = [];
    } else {
      const { data } = await admin
        .from('push_subscriptions')
        .select('id, user_id, endpoint, p256dh, auth')
        .in('user_id', userIds);
      subs = (data ?? []) as PushSubscription[];
    }
  }

  // Users store these addresses themselves, so only real push services are contacted.
  subs = subs.filter(sub => isPushEndpoint(sub.endpoint));
  const recipientCount = subs.length;

  if (previewOnly) {
    return jsonResponse(200, { success: true, recipientCount });
  }

  const vapidPublicKey = Deno.env.get('VAPID_PUBLIC_KEY');
  const vapidPrivateKey = Deno.env.get('VAPID_PRIVATE_KEY');
  const vapidSubject = Deno.env.get('VAPID_SUBJECT');
  if (!vapidPublicKey || !vapidPrivateKey || !vapidSubject) {
    return jsonResponse(500, { success: false, message: 'VAPID keys not configured' });
  }

  const payload = {
    title: title!,
    body: msgBody!,
    url: url || '/dashboard',
    icon: icon || '/img/icon-192.png',
    tag: `broadcast-${Date.now()}`,
  };

  let deliveredCount = 0;
  let failedCount = 0;
  let staleCleaned = 0;

  for (let i = 0; i < subs.length; i += PARALLEL_SENDS) {
    await Promise.all(subs.slice(i, i + PARALLEL_SENDS).map(async (sub) => {
      const result = await sendWebPush(sub, payload, vapidPublicKey, vapidPrivateKey, vapidSubject);
      if (result.ok) {
        deliveredCount++;
        return;
      }
      failedCount++;
      // Only delete subscription if push service says it's gone (404/410)
      if (result.status === 404 || result.status === 410) {
        await admin.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
        staleCleaned++;
      }
    }));
  }

  const { data: broadcastRow } = await admin
    .from('broadcasts')
    .insert({
      sent_by: user.id,
      sent_by_name: profile.name ?? null,
      title: title!,
      body: msgBody!,
      url: url ?? null,
      icon: icon ?? null,
      target_type: targetType,
      target_value: targetValue ?? null,
      recipient_count: recipientCount,
      delivered_count: deliveredCount,
      failed_count: failedCount,
      stale_cleaned: staleCleaned,
    })
    .select('id')
    .single();

  // Also log to notifications table for in-app bell (best effort, only for ALL/ORG with org)
  // Skip — would need per-user-org fan-out; broadcasts table is the audit source.

  console.log(
    `[admin-send-push] sent_by=${user.id} target=${targetType}:${targetValue ?? '-'} ` +
    `recipients=${recipientCount} delivered=${deliveredCount} failed=${failedCount}`,
  );

  return jsonResponse(200, {
    success: true,
    broadcastId: broadcastRow?.id,
    recipientCount,
    deliveredCount,
    failedCount,
    staleCleaned,
  });
  } catch (err) {
    console.error('[admin-send-push] unhandled', err);
    return jsonResponse(500, {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    });
  }
});
