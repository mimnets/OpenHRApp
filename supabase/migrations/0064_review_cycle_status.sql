-- Migration 0064: review cycles get the status and the competencies that the app saves
--
-- src/services/review.service.ts writes status and active_competencies, but review_cycles never had
-- these columns, so no cycle could be created or changed.
--
-- Existing cycles: past the review deadline (or the period end, without a deadline) become CLOSED,
-- so the nightly job sends no late notices about them. Active ones become OPEN, others UPCOMING.
--
-- Run before installing the new cron-review-transitions. Safe to run more than once.
-- Apply by hand in the Supabase SQL Editor (same as 0040-0063).

BEGIN;

ALTER TABLE public.review_cycles ADD COLUMN IF NOT EXISTS active_competencies jsonb;
ALTER TABLE public.review_cycles ADD COLUMN IF NOT EXISTS status text;

UPDATE public.review_cycles SET
  status = CASE
    WHEN COALESCE(review_end_date, end_date) < (now() AT TIME ZONE 'UTC')::date THEN 'CLOSED'
    WHEN is_active THEN 'OPEN'
    ELSE 'UPCOMING' END,
  is_active = COALESCE(is_active, false)
    AND COALESCE(COALESCE(review_end_date, end_date) >= (now() AT TIME ZONE 'UTC')::date, true)
WHERE status IS NULL;

ALTER TABLE public.review_cycles ALTER COLUMN status SET DEFAULT 'UPCOMING';
ALTER TABLE public.review_cycles ALTER COLUMN status SET NOT NULL;
ALTER TABLE public.review_cycles DROP CONSTRAINT IF EXISTS review_cycles_status_check;
ALTER TABLE public.review_cycles ADD CONSTRAINT review_cycles_status_check
  CHECK (status IN ('UPCOMING', 'OPEN', 'CLOSED', 'ARCHIVED'));

COMMIT;

NOTIFY pgrst, 'reload schema';

-- Shows the result. Expect: 0064 is live, and the number of cycles per status.
SELECT '0064 is live' AS result,
       (SELECT jsonb_object_agg(status, n) FROM (SELECT status, count(*) AS n FROM public.review_cycles GROUP BY status) s) AS cycles;
