-- One-off block of tabs unpaid since before 10 December 2026, run the
-- first morning after go-live, and automatic blocks that lift themselves.
--
-- Asked for by Nikki: tabs still unpaid after the 10th are switched to
-- blocked. That is debt for drinks up to the end of the 9th's trading day
-- (a trading day ends at 06:00). This went live after the 10th, so the job
-- runs the first morning it can and blocks only tabs that have been owing
-- since before 06:00 UTC on 10 December: a tab made up only of drinks
-- bought from the 10th onward is left alone. A tab blocked that way
-- unblocks itself as soon as it is paid in full. A block a member of staff
-- sets by hand is unchanged: it stays until Admin or Nikki lifts it, even
-- after payment.
--
--   1. members.tab_block_auto / tab_auto_unblocked_at
--   2. auto_block_outstanding_tabs() and the one-shot pg_cron job
--   3. the unblock guard also protects tab_block_auto and
--      tab_auto_unblocked_at
--   4. members_tab_auto_unblock: the lift, in one place for every way a tab
--      can clear (till settle, part payment reaching zero, one more and
--      settle, card payment from the member app, adjustment, removed drink)
--   5. undo_tab_settlement puts an automatic block back
--
-- Nothing here touches the audit layer's own functions or triggers, so
-- auditlog.accept_manifest() is not called. The new columns are captured
-- like any other (the capture trigger stores whole rows).

-- Adding columns and triggers takes a brief lock on members. If a till is
-- mid-sale for longer than this, fail cleanly (nothing applied) so the
-- migration can simply be run again.
set local lock_timeout = '10s';

-- ── 1. Columns ───────────────────────────────────────────────────────────

alter table members add column if not exists tab_block_auto boolean not null default false;
alter table members add column if not exists tab_auto_unblocked_at timestamptz;

comment on column members.tab_block_auto is
  'True while the current tab block was made by the system (auto_block_outstanding_tabs), not by a member of staff. Such a block lifts itself when the balance reaches zero. Always false when tab_blocked is false.';
comment on column members.tab_auto_unblocked_at is
  'When an automatic tab block last lifted itself. Read by undo_tab_settlement to put the block back if the payment that lifted it is undone.';

-- ── 2. The block ─────────────────────────────────────────────────────────

-- Blocks tabs with money owing that are not already blocked, and marks the
-- block automatic. Returns how many it blocked.
--
--   auto_block_outstanding_tabs()         every tab with money owing (the
--                                         plain rule, for running by hand)
--   auto_block_outstanding_tabs(instant)  only tabs that have been owing
--                                         since before that instant
--
-- "Owing since" is when the oldest thing still on the tab went on it,
-- worked out exactly as the inner opened_at of open_tab_ages
-- (20261125120000): the earliest tab drink not taken off, rung or recorded
-- after the last full settlement, or the earliest amount added by an
-- adjustment after it, whichever is first. Deliberately NOT the later of
-- that and the last payment, which is what the Tabs page shows as "unpaid
-- since": a part payment must not excuse an old debt. A member with money
-- owing and no such drink or adjustment at all (a balance from before the
-- data) counts as old and is blocked.
--
-- ONE statement on purpose, with the condition inline: an UPDATE re-checks
-- its WHERE clause on each row under that row's lock, so a payment landing
-- at the same moment is either already counted (balance zero: not blocked)
-- or waits and then lifts the block through the trigger below.
--
-- Members staff have already blocked are skipped by "not tab_blocked" and
-- so keep their manual block exactly as it is. Safe to run again: a second
-- run finds nothing to do.
--
-- One function with a defaulted parameter, not two: an earlier draft had
-- no parameter, and a zero-argument overload left behind would make the
-- bare call ambiguous.
drop function if exists auto_block_outstanding_tabs();

create or replace function auto_block_outstanding_tabs(p_owing_since_before timestamptz default null)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  update members m
     set tab_blocked = true,
         tab_blocked_at = now(),
         tab_blocked_by = null,
         tab_block_auto = true
   where coalesce(m.tab_balance, 0) > 0
     and not m.tab_blocked
     and (p_owing_since_before is null
          or coalesce(
               least(
                 (select min(greatest(o.created_at, o.recorded_at))
                    from orders o
                   where o.member_id = m.id
                     and o.payment_method = 'tab'
                     and o.status <> 'voided'
                     and greatest(o.created_at, o.recorded_at) > coalesce(m.last_settled_at, '-infinity'::timestamptz)),
                 (select min(a.created_at)
                    from tab_adjustments a
                   where a.member_id = m.id
                     and a.amount > 0
                     and a.created_at > coalesce(m.last_settled_at, '-infinity'::timestamptz))
               ) < p_owing_since_before,
               true));
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Not for tills, members or anonymous callers: the job and the SQL editor only.
revoke execute on function auto_block_outstanding_tabs(timestamptz) from public, anon, authenticated;

-- What the pg_cron job runs. Separate from the function above so that the
-- function stays a plain "block what is outstanding" that can be run by
-- hand, while the job:
--   * names itself in the audit log. auditlog.ctx() reads auditlog.via for
--     work that is not an API request (as auditlog.seal_job does), so each
--     block is recorded as made by "Automatic job", not by "someone working
--     directly in the database". Must be set before anything in this
--     transaction asks who is calling.
--   * blocks only tabs owing since before 06:00 UTC on 10 December 2026,
--     the end of the 9th's trading day.
--   * only blocks between 11 and 31 December 2026. The cron pattern is
--     daily, so a job that somehow survived must not block anyone on a
--     later date; and 10 December has gone, so nothing may act as if it
--     were still to come.
--   * removes itself the first time it fires, whatever the date. In its
--     own block: failing to unschedule must not undo the block that has
--     just been made (a second firing would find nothing new to block
--     among the same old tabs, and stops on 31 December regardless).
-- p_today exists so the tests can run it for a chosen day.
create or replace function run_tab_auto_block_dec_2026(p_today date default (now() at time zone 'UTC')::date)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer := 0;
begin
  perform set_config('auditlog.via', 'cron:tab-auto-block-dec-2026', true);

  if p_today between date '2026-12-11' and date '2026-12-31' then
    v_count := auto_block_outstanding_tabs(timestamptz '2026-12-10 06:00:00+00');
  end if;

  begin
    perform cron.unschedule('tab-auto-block-dec-2026'::text);
  exception when others then
    raise warning 'tab-auto-block-dec-2026 could not unschedule itself: %', sqlerrm;
  end;

  return v_count;
end;
$$;

revoke execute on function run_tab_auto_block_dec_2026(date) from public, anon, authenticated;

-- Daily at 06:10 UTC (GMT in December, so 06:10 at the bar), ten minutes
-- after a trading day ends. The date this was meant for, 10 December, had
-- passed before it went live, so there is no date in the pattern: the job
-- does its work the first morning after the migration is live and then
-- removes itself (see above). Not guarded with an exception handler,
-- unlike the audit schedules: this job is already late, so if pg_cron is
-- missing the migration must fail where someone will see it.
-- cron.schedule() by name replaces an existing job of the same name.
select cron.schedule(
  'tab-auto-block-dec-2026',
  '10 6 * * *',
  'select run_tab_auto_block_dec_2026()'
);
