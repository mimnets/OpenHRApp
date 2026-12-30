import { beforeEach, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => [] as any[]);
vi.mock('../services/supabase', () => {
  const q: any = {
    insert: (v: any) => { sent.push(v); return q; },
    update: (v: any) => { sent.push(v); return q; },
    eq: () => q, select: () => q, single: async () => ({ data: { id: 'c' }, error: null }),
  };
  return { supabase: { from: () => q }, isSupabaseConfigured: () => true };
});

import { reviewService } from '../services/review.service';

beforeEach(() => { sent.length = 0; });

// The form sends '' for a date that was left blank or cleared, and Postgres refuses '' as a date.
it('saves blank review dates as null', async () => {
  const cycle: any = { name: 'Q4', startDate: '2026-10-01', endDate: '2026-12-31', reviewStartDate: '', reviewEndDate: '' };
  await reviewService.createReviewCycle(cycle);
  await reviewService.updateReviewCycle('c', cycle);
  await reviewService.updateReviewCycle('c', { status: 'OPEN' });
  const blank = { review_start_date: null, review_end_date: null };
  expect(sent.slice(0, 2)).toEqual([expect.objectContaining(blank), expect.objectContaining(blank)]);
  expect(sent[2]).toEqual({ status: 'OPEN' });
});
