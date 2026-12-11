-- One-off block of tabs not settled by end of play on Thursday 10 December
-- 2026, and automatic blocks that lift themselves.
--
-- Nikki's rule: all tabs had to be settled by end of play on the 10th. End
-- of play is the end of the 10th's trading day (a trading day ends at
-- 06:00), so the cut-off is 06:00 UTC on 11 December. Tabs still carrying
-- debt from before that instant are switched to blocked: a tab made up
-- only of drinks bought at or after it is left alone. A tab blocked that
-- way unblocks itself as soon as it is paid in full. A block a member of
-- staff sets by hand is unchanged: it stays until Admin or Nikki lifts it,
-- even after payment.
--
--   1. members.tab_block_auto / tab_auto_unblocked_at
--   2. auto_block_outstanding_tabs(), and run_tab_auto_block_dec_2026():
--      the one run, made by the last statement of this file (section 6)
--   3. the unblock guard also protects tab_block_auto and
--      tab_auto_unblocked_at
--   4. members_tab_auto_unblock: the lift, in one place for every way a tab
--      can clear (till settle, part payment reaching zero, one more and
--      settle, card payment from the member app, adjustment, removed drink)
--   5. undo_tab_settlement puts an automatic block back
--   6. the run itself
--
-- THE BLOCK HAPPENS AS THIS MIGRATION IS APPLIED (between 11 and 31
-- December 2026, once). There is no scheduled job.
--
-- Nothing here touches the audit layer's own functions or triggers, so
-- auditlog.accept_manifest() is not called. The new columns are captured
-- like any other (the capture trigger stores whole rows). The one new
-- table is given the capture triggers the documented way, with
-- auditlog.attach_all(): the manifest is of trigger definitions with the
-- table name taken out, so that changes nothing in it either.

-- Adding columns and triggers takes a brief lock on members, and the run
-- at the end locks each tab row it blocks. If a till is mid-sale for
-- longer than this, fail cleanly (nothing applied, nobody blocked) so the
-- migration can simply be run again.
--
-- Everything outside a function body below is schema-qualified: nothing
-- depends on the search_path of whoever applies this.
set local lock_timeout = '10s';

-- ── 1. Columns ───────────────────────────────────────────────────────────

alter table public.members add column if not exists tab_block_auto boolean not null default false;
alter table public.members add column if not exists tab_auto_unblocked_at timestamptz;

comment on column public.members.tab_block_auto is
  'True while the current tab block was made by the system (auto_block_outstanding_tabs), not by a member of staff. Such a block lifts itself when the balance reaches zero. Always false when tab_blocked is false.';
comment on column public.members.tab_auto_unblocked_at is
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
--   * tab drinks not taken off, counted from when they were RUNG
--     (orders.created_at, the till's clock), and
--   * amounts added by an adjustment,
-- but not the "Undid ... tab payment" row undo_tab_settlement writes: that
-- is old money put back, not something new on the tab.
-- If the balance is no bigger than that, every penny of it can be drinks
-- bought since, and the tab is left alone. If it is bigger, the difference
-- can only be older debt.
--
-- When rung, not when recorded. A sale replayed late from a till's offline
-- queue has a recorded_at later than its created_at (20261125120000), and
-- open_tab_ages and the Tabs page count it from whichever is later,
-- because their question is "is this drink on the current tab?". The
-- question here is Nikki's: was it bought before the deadline? A drink
-- rung before the cut-off is old debt whenever it reached the database.
-- Nothing in 20261125120000 makes created_at unsafe for this: the till
-- sends it with every sale (the column defaults to now() otherwise), and
-- recorded_at is only ever the same instant or later. An order with no
-- created_at at all would count as old.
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
-- so keep their manual block exactly as it is. Run again straight away it
-- finds nothing to do; run again LATER it blocks again any tab that Admin
-- or Nikki has unblocked in the meantime and that still qualifies. That is
-- what running it by hand means, and why the one automatic run (below) is
-- held to once by a marker and this function is not.
--
-- One function with a defaulted parameter, not two: an earlier draft had
-- no parameter, and a zero-argument overload left behind would make the
-- bare call ambiguous.
drop function if exists public.auto_block_outstanding_tabs();

create or replace function public.auto_block_outstanding_tabs(p_owing_since_before timestamptz default null)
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
                   and o.created_at >= p_owing_since_before)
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

-- Not for tills, members or anonymous callers: this migration and the SQL editor only.
revoke execute on function public.auto_block_outstanding_tabs(timestamptz) from public, anon, authenticated;

-- The marker that makes the run below happen once. One row per run made;
-- there is only ever one. A table because nothing else in the schema could
-- hold it: the only settings table is auditlog.settings, which is the
-- audit layer's own (one fixed row, and its code is fingerprinted).
--
-- Nobody but the database reads or writes it: row security on with no
-- policy, and Supabase's default grants to the API roles taken away. A
-- till that could insert the row would stop the block from ever running;
-- one that could delete it would let it run twice.
--
-- It is a table in schema public, so the audit layer expects to be
-- recording it (auditlog.coverage() would report it as a gap every night
-- otherwise). attach_all() only touches tables that lack the triggers, so
-- here it locks nothing but this new, empty table. The key is called id
-- because the capture trigger is created with the key column's name in it
-- and the audit manifest fingerprints the distinct trigger definitions: a
-- key by any other name would be a definition it has not seen, and would
-- need accept_manifest().
create table if not exists public.tab_auto_block_runs (
  id text primary key,
  ran_at timestamptz not null default now(),
  blocked integer
);
comment on table public.tab_auto_block_runs is
  'One row once run_tab_auto_block_dec_2026() has made its one run: when, and how many tabs it blocked. While the row is there the run will not happen again.';
alter table public.tab_auto_block_runs enable row level security;
revoke all on table public.tab_auto_block_runs from public, anon, authenticated;
select auditlog.attach_all();

-- The one run. Called by the last statement of this migration (section 6)
-- and by nothing else: there is no scheduled job. Separate from the
-- function above so that that one stays a plain "block what is
-- outstanding" that can be run by hand, while this:
--   * names itself in the audit log. auditlog.ctx() reads auditlog.via for
--     work that is not an API request (as auditlog.seal_job does), so each
--     block is recorded as made by "Automatic job", not by "someone working
--     directly in the database". THE NAME IS HISTORICAL: it was first
--     written as a pg_cron job, and the till's wording for these entries
--     (src/lib/audit/describe.js) is keyed on 'cron:'. It is run by the
--     migration.
--     auditlog.ctx() remembers its answer for the whole transaction, so
--     the memory is cleared as the name is set, and the name is taken off
--     and the memory cleared again on the way out: whatever else runs in
--     the same transaction, before or after (the rest of a migration,
--     other statements pasted into the SQL editor), is recorded as what it
--     is and not as this.
--   * blocks only tabs owing since before 06:00 UTC on 11 December 2026,
--     the end of the 10th's trading day: those that owe more than has gone
--     on the tab since then.
--   * only acts between 11 and 31 December 2026. Every database built from
--     these migrations runs this (a local one, CI, a restore that is
--     migrated again next year): outside those dates it does nothing at
--     all and leaves no marker.
--   * acts ONCE. Running the plain function twice is harmless only while
--     nobody has been unblocked in between: a second run would block again
--     every tab Admin or Nikki had chosen to unblock early that still owed
--     old debt. So the marker row is written first (two runs at the same
--     moment: the second waits on the primary key, then finds it taken)
--     and in the same transaction as the block: either both happen or
--     neither does. To run it again on purpose, delete the row.
-- Returns how many tabs it blocked. p_today exists so the tests can run it
-- for a chosen day.
create or replace function public.run_tab_auto_block_dec_2026(p_today date default (now() at time zone 'UTC')::date)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_via_before text := coalesce(current_setting('auditlog.via', true), '');
  v_count integer := 0;
begin
  perform set_config('auditlog.via', 'cron:tab-auto-block-dec-2026', true);
  perform set_config('auditlog.ctx_cache', '', true);

  if p_today between date '2026-12-11' and date '2026-12-31' then
    insert into tab_auto_block_runs (id) values ('tab-auto-block-dec-2026')
    on conflict (id) do nothing;
    if found then
      v_count := auto_block_outstanding_tabs(timestamptz '2026-12-11 06:00:00+00');
      update tab_auto_block_runs set blocked = v_count where id = 'tab-auto-block-dec-2026';
    end if;
  end if;

  perform set_config('auditlog.via', v_via_before, true);
  perform set_config('auditlog.ctx_cache', '', true);
  return v_count;
end;
$$;

revoke execute on function public.run_tab_auto_block_dec_2026(date) from public, anon, authenticated;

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
-- tabs.unblock_ok. A migration and the SQL editor are not API callers and
-- are not restricted.
--
-- The self-lifting trigger (section 4) writes both columns too, for
-- payments taken by tills. That never reaches this guard: the guard fires
-- only for columns the STATEMENT names, and it has already run by the time
-- that trigger changes anything.
create or replace function public.members_guard_tab_unblock()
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

drop trigger if exists members_guard_tab_unblock on public.members;
create trigger members_guard_tab_unblock
  before update of tab_blocked, tab_block_auto, tab_auto_unblocked_at on public.members
  for each row execute function public.members_guard_tab_unblock();

-- ── 4. Self-lifting ──────────────────────────────────────────────────────

-- An automatic block lifts itself when the tab's balance reaches zero.
-- One place, so every route is covered and no money function is restated.
-- Also keeps tab_block_auto honest:
--   * whenever a tab ends up unblocked (an early unblock by Admin or Nikki
--     included), the flag is cleared;
--   * when a member of staff puts their name to an automatic block, it
--     becomes a hand block. That is Block pressed at a till whose screen
--     still showed the member unblocked: setTabBlocked (src/lib/tabs.js)
--     sends tab_blocked = true with tab_blocked_by = the member of staff,
--     on a row the system had already blocked with tab_blocked_by null.
--     They meant to block this member, so the block is theirs and stays
--     until Admin or Nikki lifts it. (The guard in section 3 has already
--     run by now and saw tab_block_auto unchanged, so it does not take
--     this for a till writing the flag.)
--
-- Known and accepted: any member of staff who adjusts an automatically
-- blocked tab down to zero, or removes its last drink, lifts the block.
-- Both are already recorded in the audit log with who did it.
create or replace function public.members_tab_auto_unblock()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if old.tab_blocked and old.tab_block_auto and new.tab_blocked
     and old.tab_blocked_by is null and new.tab_blocked_by is not null then
    new.tab_block_auto := false;
  end if;
  if old.tab_blocked and old.tab_block_auto and new.tab_blocked and new.tab_block_auto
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
drop trigger if exists members_tab_auto_unblock on public.members;
create trigger members_tab_auto_unblock
  before update on public.members
  for each row execute function public.members_tab_auto_unblock();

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
create or replace function public.undo_tab_settlement(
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

revoke execute on function public.undo_tab_settlement(uuid, uuid) from public, anon;
grant execute on function public.undo_tab_settlement(uuid, uuid) to authenticated;

-- ── 6. The run ───────────────────────────────────────────────────────────

-- LAST, so that the columns, the guard, the self-lifting trigger and undo
-- are all in place before the first tab is blocked, and in the same
-- transaction as all of them: if the block fails, nothing above is applied
-- either, and the migration can be run again.
--
-- Between 11 and 31 December 2026 this blocks every tab that owes more
-- than has gone on it since 06:00 UTC on 11 December, once. On any other
-- date, and on any later run, it does nothing (section 2).
--
-- The lock_timeout at the top still applies: a tab row held by a payment
-- for longer than that fails the whole migration cleanly.
select public.run_tab_auto_block_dec_2026();
