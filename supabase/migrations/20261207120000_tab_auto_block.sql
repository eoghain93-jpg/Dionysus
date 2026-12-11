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
-- "Owing since before the instant" means: the member owes MORE than
-- everything that has gone on the tab since that instant. What went on
-- since is
--   * tab drinks not taken off, counted from when they were rung or
--     recorded, whichever is later (as open_tab_ages, 20261125120000), and
--   * amounts added by an adjustment,
-- but not the "Undid ... tab payment" row undo_tab_settlement writes: that
-- is old money put back, not something new on the tab.
-- If the balance is no bigger than that, every penny of it can be drinks
-- bought since, and the tab is left alone. If it is bigger, the difference
-- can only be older debt.
--
-- So whatever has been paid, by whatever route, counts against the OLDEST
-- debt first:
--   * a part payment does not excuse an old debt (the balance still
--     exceeds what is new);
--   * an old tab cleared in full and run up again is not old, HOWEVER it
--     was cleared. An earlier draft measured from members.last_settled_at,
--     which only a full settle at the till stamps: a member who paid from
--     the member app (record_tab_payment), or whose tab was adjusted to
--     zero, and who then bought one drink would have been blocked for it;
--   * a balance with nothing behind it at all (from before the data)
--     counts as old and is blocked.
-- This is deliberately not the "unpaid since" the Tabs page shows, which
-- moves forward on any payment.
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
          or m.tab_balance >
               (select coalesce(sum(o.total_amount), 0)
                  from orders o
                 where o.member_id = m.id
                   and o.payment_method = 'tab'
                   and o.status <> 'voided'
                   and greatest(o.created_at, o.recorded_at) >= p_owing_since_before)
             + (select coalesce(sum(a.amount), 0)
                  from tab_adjustments a
                 where a.member_id = m.id
                   and a.amount > 0
                   and a.created_at >= p_owing_since_before
                   -- the wording undo_tab_settlement writes (section 5)
                   and a.reason not like 'Undid % tab payment of £%'));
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
--     the end of the 9th's trading day: those that owe more than has gone
--     on the tab since then.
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

-- ── 3. The guard also protects tab_block_auto and tab_auto_unblocked_at ──

-- As 20261124120000 (a till, member or anonymous caller cannot take a tab
-- from blocked to unblocked except through unblock_tab), plus: those
-- callers cannot change
--   * tab_block_auto. Otherwise a till could mark a manual block automatic
--     and have it lift on the next payment.
--   * tab_auto_unblocked_at. undo_tab_settlement (below) reads it to decide
--     whether the payment being undone is the one that lifted an automatic
--     block. A till that could blank it could settle, blank it, undo, and
--     keep both the money and an open tab.
--
-- "is distinct from", so a row re-sent with either value unchanged is fine.
-- The app's own code that must set them (undo_tab_settlement, below) says
-- so with tabs.auto_block_ok, the same way unblock_tab uses
-- tabs.unblock_ok. The cron job and the SQL editor are not API callers and
-- are not restricted.
--
-- The self-lifting trigger (section 4) writes both columns too, for
-- payments taken by tills. That never reaches this guard: the guard fires
-- only for columns the STATEMENT names, and it has already run by the time
-- that trigger changes anything.
create or replace function members_guard_tab_unblock()
returns trigger
language plpgsql
security definer
set search_path = public, auditlog, extensions
as $$
begin
  if old.tab_blocked and not new.tab_blocked
     and coalesce(current_setting('tabs.unblock_ok', true), '') <> 'on'
     and (auditlog.ctx()).actor in ('till', 'member', 'anon') then
    raise exception 'Only Admin or Nikki can unblock a tab'
      using errcode = 'insufficient_privilege';
  end if;
  if new.tab_block_auto is distinct from old.tab_block_auto
     and coalesce(current_setting('tabs.auto_block_ok', true), '') <> 'on'
     and (auditlog.ctx()).actor in ('till', 'member', 'anon') then
    raise exception 'Only the system can mark a tab block as automatic'
      using errcode = 'insufficient_privilege';
  end if;
  if new.tab_auto_unblocked_at is distinct from old.tab_auto_unblocked_at
     and coalesce(current_setting('tabs.auto_block_ok', true), '') <> 'on'
     and (auditlog.ctx()).actor in ('till', 'member', 'anon') then
    raise exception 'Only the system can record when a tab unblocked itself'
      using errcode = 'insufficient_privilege';
  end if;
  return new;
end;
$$;

drop trigger if exists members_guard_tab_unblock on members;
create trigger members_guard_tab_unblock
  before update of tab_blocked, tab_block_auto, tab_auto_unblocked_at on members
  for each row execute function members_guard_tab_unblock();

-- ── 4. Self-lifting ──────────────────────────────────────────────────────

-- An automatic block lifts itself when the tab's balance reaches zero.
-- One place, so every route is covered and no money function is restated.
-- Also keeps tab_block_auto honest: whenever a tab ends up unblocked (an
-- early unblock by Admin or Nikki included), the flag is cleared.
--
-- Known and accepted: any member of staff who adjusts an automatically
-- blocked tab down to zero, or removes its last drink, lifts the block.
-- Both are already recorded in the audit log with who did it.
create or replace function members_tab_auto_unblock()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.tab_blocked and old.tab_block_auto and new.tab_blocked
     and coalesce(new.tab_balance, 0) <= 0 then
    new.tab_blocked := false;
    new.tab_blocked_at := null;
    new.tab_blocked_by := null;
    new.tab_auto_unblocked_at := now();
  end if;
  if not new.tab_blocked then
    new.tab_block_auto := false;
  end if;
  return new;
end;
$$;

-- THE NAME IS LOAD-BEARING. Postgres fires BEFORE triggers of the same
-- kind in name order, and this one must fire LAST of the three on members:
--
--   aa_audit_guard_fields      (update of tab_balance, pin_hash, ...)
--   members_guard_tab_unblock  (update of tab_blocked, tab_block_auto,
--                               tab_auto_unblocked_at)
--   members_tab_auto_unblock   (every update)                 <- this one
--
--   * after aa_audit_guard_fields: that guard puts back a tab_balance a
--     till tried to write straight into the row. The lift must see the
--     balance as it will really be stored, or "PATCH tab_balance = 0"
--     would be a way to lift a block.
--   * after members_guard_tab_unblock: the guard must judge what the
--     CALLER asked for. It is column-specific, so it does not fire at all
--     for a payment (which never names tab_blocked); and for a statement
--     that does name it, it has already run by the time this trigger
--     changes anything, so it never mistakes this lift for a till
--     unblocking a tab, nor this trigger's clearing of tab_block_auto
--     (or its stamping of tab_auto_unblocked_at) for a till writing them.
--
-- "members_auto_unblock" would sort BEFORE the guard and break the second
-- point. supabase/tests/tab_auto_block.test.sql asserts the order and that
-- nothing fires after this.
drop trigger if exists members_tab_auto_unblock on members;
create trigger members_tab_auto_unblock
  before update on members
  for each row execute function members_tab_auto_unblock();

-- ── 5. Undo puts an automatic block back ─────────────────────────────────

-- As 20261021190000, plus: if the payment being undone is the one that
-- lifted an automatic block, the block goes back. Otherwise "settle, then
-- undo" would be a way round the block.
--
-- "Is the one that lifted it": the lift happened at or after this payment
-- (tab_auto_unblocked_at >= the payment's created_at; both are the same
-- now() when settle_tab did both in one transaction). Only the member's
-- LATEST payment can be undone, so nothing later can have re-lifted it.
-- A tab that staff have since blocked by hand is left as they set it.
--
-- tab_blocked_at becomes the time of the undo: the original time was
-- cleared when the block lifted.
create or replace function undo_tab_settlement(
  p_order_id uuid,
  p_staff_id uuid
)
returns numeric
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order orders%rowtype;
  v_trading_date date;
  v_new_balance numeric;
  v_blocked boolean;
  v_auto_unblocked_at timestamptz;
begin
  if auth.uid() is not null and not is_till_device(auth.uid()) then
    raise exception 'permission denied: till devices only';
  end if;

  -- Lock the order row so a double-tap can't undo it twice
  select * into v_order
    from orders
    where id = p_order_id and status = 'paid'
    for update;

  if not found then
    raise exception 'payment not found or already undone';
  end if;

  if not v_order.is_tab_settlement or v_order.member_id is null then
    raise exception 'this sale is not a tab payment';
  end if;

  -- Trading day: 06:00–06:00 UTC, matching src/lib/tradingDay.js
  v_trading_date := ((v_order.created_at at time zone 'UTC') - interval '6 hours')::date;

  if v_trading_date <> ((now() at time zone 'UTC') - interval '6 hours')::date then
    raise exception 'only today''s tab payments can be undone — ask the manager';
  end if;

  if exists (select 1 from z_reports where report_date = v_trading_date) then
    raise exception 'today has already been closed — ask the manager';
  end if;

  -- Lock the member, and read the block state under that lock.
  select tab_blocked, tab_auto_unblocked_at
    into v_blocked, v_auto_unblocked_at
    from members
    where id = v_order.member_id
    for update;

  if exists (
    select 1 from orders
    where member_id = v_order.member_id
      and is_tab_settlement
      and status = 'paid'
      and created_at > v_order.created_at
  ) then
    raise exception 'there is a later payment on this tab — undo that one first';
  end if;

  update orders set status = 'voided' where id = p_order_id;

  update members
    set tab_balance = coalesce(tab_balance, 0) + v_order.total_amount,
        last_settled_at = v_order.prev_last_settled_at
    where id = v_order.member_id
    returning tab_balance into v_new_balance;

  if not v_blocked
     and v_auto_unblocked_at is not null
     and v_auto_unblocked_at >= v_order.created_at
     and v_new_balance > 0 then
    -- members_guard_tab_unblock lets only the system write tab_block_auto
    -- and tab_auto_unblocked_at; this function is the system.
    perform set_config('tabs.auto_block_ok', 'on', true);
    update members
      set tab_blocked = true,
          tab_blocked_at = now(),
          tab_blocked_by = null,
          tab_block_auto = true,
          tab_auto_unblocked_at = null
      where id = v_order.member_id;
    perform set_config('tabs.auto_block_ok', '', true);
  end if;

  insert into tab_adjustments (member_id, amount, reason, staff_id)
  values (
    v_order.member_id,
    v_order.total_amount,
    format('Undid %s tab payment of £%s taken at %s',
           v_order.payment_method,
           to_char(v_order.total_amount, 'FM999990.00'),
           to_char(v_order.created_at at time zone 'Europe/London', 'HH24:MI')),
    p_staff_id
  );

  return v_new_balance;
end;
$$;

revoke execute on function undo_tab_settlement(uuid, uuid) from public, anon;
grant execute on function undo_tab_settlement(uuid, uuid) to authenticated;
