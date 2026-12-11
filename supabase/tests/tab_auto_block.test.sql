-- Tests for 20261207120000_tab_auto_block.sql: the one-off block of tabs
-- not settled by end of play on 10 December 2026 (06:00 UTC on the 11th),
-- automatic blocks that lift themselves when the tab clears, and undo
-- putting the block back.
--
-- Run with: supabase/tests/local-db.sh up && supabase/tests/local-db.sh test
--
-- One transaction, rolled back. audit.test.sql runs first and leaves its
-- members behind, so every assertion here is about this file's own rows.

\set ON_ERROR_STOP 1
\set QUIET 1
\o /dev/null
set client_min_messages = warning;

begin;

create function pg_temp.ok(cond boolean, msg text) returns void language plpgsql as
$$ begin if cond is not true then raise exception 'ASSERTION FAILED: %', msg; end if; end $$;

-- Did this statement raise? (Runs as whoever pg_temp.caller last became.)
create function pg_temp.refused(p_sql text) returns boolean language plpgsql as $$
begin
  execute p_sql;
  return false;
exception when others then
  return true;
end $$;

-- Become a caller the way PostgREST would present one. auditlog.ctx()
-- caches who is calling for the whole transaction, so the cache is cleared
-- on every switch.
--   'database'  no request at all: the SQL editor, a migration, a cron job
--   'till'      the test till device, optionally with a staff session token
create function pg_temp.caller(p_who text, p_method text default null, p_path text default null, p_token text default null)
returns void language plpgsql as $$
begin
  perform set_config('auditlog.ctx_cache', '', true);
  if p_who = 'database' then
    perform set_config('role', 'none', true);
    perform set_config('request.jwt.claims', '', true);
    perform set_config('request.headers', '', true);
    perform set_config('request.method', '', true);
    perform set_config('request.path', '', true);
    return;
  end if;
  perform set_config('request.jwt.claims',
    jsonb_build_object('role', 'authenticated', 'sub', '7ab10000-0000-0000-0000-0000000000d1')::text, true);
  perform set_config('request.headers',
    (jsonb_build_object('user-agent', 'TestBrowser/1.0', 'cf-connecting-ip', '203.0.113.30', 'x-app-build', 'test123')
     || case when p_token is null then '{}'::jsonb else jsonb_build_object('x-staff-session', p_token) end)::text, true);
  perform set_config('request.method', p_method, true);
  perform set_config('request.path', p_path, true);
  perform set_config('role', 'authenticated', true);
end $$;

-- ── Setup (as the database) ──────────────────────────────────────────────

insert into auth.users (id) values ('7ab10000-0000-0000-0000-0000000000d1');
insert into till_devices (auth_user_id, till_id, name)
values ('7ab10000-0000-0000-0000-0000000000d1', 'till-9', 'Auto block test till');

-- Nikki may unblock; Kim may not.
insert into members (id, name, membership_number, membership_tier, can_unblock_tabs) values
  ('7ab10000-0000-0000-0000-0000000000e1', 'Nikki Test', 'T-AB-N', 'staff', true),
  ('7ab10000-0000-0000-0000-0000000000e2', 'Kim Test', 'T-AB-K', 'staff', false);

insert into members (id, name, membership_number, tab_balance) values
  ('7ab10000-0000-0000-0000-000000000001', 'Owes And Pays In Full', 'T-AB-01', 12.50),
  ('7ab10000-0000-0000-0000-000000000002', 'Owes Nothing', 'T-AB-02', 0),
  ('7ab10000-0000-0000-0000-000000000003', 'Blocked By Staff', 'T-AB-03', 8.00),
  ('7ab10000-0000-0000-0000-000000000004', 'Pays Part', 'T-AB-04', 20.00),
  ('7ab10000-0000-0000-0000-000000000005', 'Pays By App', 'T-AB-05', 6.00),
  ('7ab10000-0000-0000-0000-000000000006', 'Paid Then Undone', 'T-AB-06', 9.00),
  ('7ab10000-0000-0000-0000-000000000007', 'Unblocked Early By Nikki', 'T-AB-07', 4.00),
  ('7ab10000-0000-0000-0000-000000000008', 'Till Tries It On', 'T-AB-08', 7.00),
  ('7ab10000-0000-0000-0000-000000000009', 'Statement Lists The Flag', 'T-AB-09', 3.00),
  ('7ab10000-0000-0000-0000-00000000000a', 'Adjusted To Zero', 'T-AB-10', 5.00),
  ('7ab10000-0000-0000-0000-000000000021', 'Blocked Again From A Stale Screen', 'T-AB-41', 7.50),
  ('7ab10000-0000-0000-0000-000000000022', 'Lifted Earlier, Settled Later, Undone', 'T-AB-42', 6.00),
  ('7ab10000-0000-0000-0000-000000000023', 'Blocked By Hand After The Lift', 'T-AB-43', 6.00),
  ('7ab10000-0000-0000-0000-000000000024', 'Only Drink Removed', 'T-AB-44', 5.40),
  ('7ab10000-0000-0000-0000-000000000025', 'Blocked By Staff, Adjusted To Zero', 'T-AB-45', 5.00),
  ('7ab10000-0000-0000-0000-000000000026', 'Blocked By Hand At The Till', 'T-AB-46', 0);

-- Who the block may and may not catch. Nikki's rule: all tabs had to be
-- settled by end of play on Thursday 10 December 2026. End of play is the
-- end of the 10th's trading day, 06:00 UTC on the 11th. Old debt is
-- anything put on the tab before that instant and still unpaid; a tab made
-- up only of drinks bought at or after it is not blocked. Members ...01 to
-- ...0a above have a balance and no orders or adjustments at all (a balance
-- from before the data): they count as old.
insert into members (id, name, membership_number, tab_balance, last_settled_at) values
  ('7ab10000-0000-0000-0000-000000000011', 'New Drinks Only', 'T-AB-21', 10.80, null),
  ('7ab10000-0000-0000-0000-000000000012', 'Old Drink And Newer Ones', 'T-AB-22', 10.80, null),
  ('7ab10000-0000-0000-0000-000000000013', 'Old Tab Part Paid At The Till On The 11th', 'T-AB-23', 15.00, null),
  ('7ab10000-0000-0000-0000-000000000014', 'Old Tab Part Paid By App On The 11th', 'T-AB-24', 12.00, null),
  ('7ab10000-0000-0000-0000-000000000015', 'New Adjustment Only', 'T-AB-25', 4.00, null),
  ('7ab10000-0000-0000-0000-000000000016', 'Old Adjustment', 'T-AB-26', 4.00, null),
  ('7ab10000-0000-0000-0000-000000000017', 'Paid Off On The 11th Then New Drinks', 'T-AB-27', 5.40,
   timestamptz '2026-12-11 20:00:00+00'),
  ('7ab10000-0000-0000-0000-000000000018', 'Last Orders On The 10th', 'T-AB-28', 5.40, null),
  ('7ab10000-0000-0000-0000-000000000019', 'Old Drink Taken Off, New Drink Left', 'T-AB-29', 5.40, null),
  -- An old tab can be cleared without last_settled_at ever being stamped:
  -- only a full settle at the till stamps it. A card payment from the
  -- member app and an adjustment do not.
  ('7ab10000-0000-0000-0000-00000000001a', 'Old Tab Paid Off By App, New Drink Since', 'T-AB-30', 5.40, null),
  ('7ab10000-0000-0000-0000-00000000001b', 'Old Tab Adjusted To Zero, New Drink Since', 'T-AB-31', 5.40, null),
  ('7ab10000-0000-0000-0000-00000000001c', 'Old Tab Nearly Paid Off By App, New Drink Since', 'T-AB-32', 6.40, null),
  ('7ab10000-0000-0000-0000-00000000001d', 'Old Tab Paid On The 11th, Payment Undone', 'T-AB-33', 9.00, null),
  -- The 10th itself is inside the deadline: a drink bought that evening
  -- had to be settled by end of play like any other.
  ('7ab10000-0000-0000-0000-00000000001f', 'Drink On The Evening Of The 10th', 'T-AB-35', 5.40, null),
  -- A sale that sat in a till's offline queue: bought before the cut-off,
  -- but it only reached the database after it. Nikki's rule is about when
  -- the drink was bought.
  ('7ab10000-0000-0000-0000-00000000001e', 'Rung Before The Cut-off, Reached The Database After', 'T-AB-34', 5.40, null);

-- recorded_at is given on every row (it defaults to the database clock).
-- Only ...1e's differs from when the drink was rung.
insert into orders (member_id, payment_method, total_amount, status, is_tab_settlement, created_at, recorded_at) values
  -- ...11: the first drink of the 11th's trading day, on the stroke of 06:00, and one that evening
  ('7ab10000-0000-0000-0000-000000000011', 'tab', 5.40, 'paid', false, '2026-12-11 06:00:00+00', '2026-12-11 06:00:00+00'),
  ('7ab10000-0000-0000-0000-000000000011', 'tab', 5.40, 'paid', false, '2026-12-11 21:15:00+00', '2026-12-11 21:15:00+00'),
  -- ...12: one drink on the 9th, one on the 11th
  ('7ab10000-0000-0000-0000-000000000012', 'tab', 5.40, 'paid', false, '2026-12-09 21:00:00+00', '2026-12-09 21:00:00+00'),
  ('7ab10000-0000-0000-0000-000000000012', 'tab', 5.40, 'paid', false, '2026-12-11 21:00:00+00', '2026-12-11 21:00:00+00'),
  -- ...13: 20.00 of drinks on the 5th (an order from before recorded_at existed), 5.00 paid at the till on the 11th
  ('7ab10000-0000-0000-0000-000000000013', 'tab', 20.00, 'paid', false, '2026-12-05 20:00:00+00', null),
  ('7ab10000-0000-0000-0000-000000000013', 'cash', 5.00, 'paid', true, '2026-12-11 19:00:00+00', '2026-12-11 19:00:00+00'),
  -- ...14: 18.00 of drinks on the 6th, 6.00 paid from the member app on the 11th (tab_payments, below)
  ('7ab10000-0000-0000-0000-000000000014', 'tab', 18.00, 'paid', false, '2026-12-06 20:00:00+00', '2026-12-06 20:00:00+00'),
  -- ...17: an old drink paid off in full on the evening of the 11th, then one more
  ('7ab10000-0000-0000-0000-000000000017', 'tab', 5.40, 'paid', false, '2026-12-07 20:00:00+00', '2026-12-07 20:00:00+00'),
  ('7ab10000-0000-0000-0000-000000000017', 'card', 5.40, 'paid', true, '2026-12-11 20:00:00+00', '2026-12-11 20:00:00+00'),
  ('7ab10000-0000-0000-0000-000000000017', 'tab', 5.40, 'paid', false, '2026-12-11 21:00:00+00', '2026-12-11 21:00:00+00'),
  -- ...18: the last drink of the 10th's trading day, a second before the cut-off
  ('7ab10000-0000-0000-0000-000000000018', 'tab', 5.40, 'paid', false, '2026-12-11 05:59:59+00', '2026-12-11 05:59:59+00'),
  -- ...19: a drink on the 9th that was taken off the tab (voided), and one on the 11th
  ('7ab10000-0000-0000-0000-000000000019', 'tab', 5.40, 'voided', false, '2026-12-09 21:00:00+00', '2026-12-09 21:00:00+00'),
  ('7ab10000-0000-0000-0000-000000000019', 'tab', 5.40, 'paid', false, '2026-12-11 21:00:00+00', '2026-12-11 21:00:00+00'),
  -- ...1a: 18.00 of drinks on the 5th, all of it paid from the member app on the 8th (tab_payments, below), one drink on the 11th
  ('7ab10000-0000-0000-0000-00000000001a', 'tab', 18.00, 'paid', false, '2026-12-05 20:00:00+00', '2026-12-05 20:00:00+00'),
  ('7ab10000-0000-0000-0000-00000000001a', 'tab', 5.40, 'paid', false, '2026-12-11 21:00:00+00', '2026-12-11 21:00:00+00'),
  -- ...1b: the same, cleared by an adjustment on the 9th (tab_adjustments, below)
  ('7ab10000-0000-0000-0000-00000000001b', 'tab', 18.00, 'paid', false, '2026-12-05 20:00:00+00', '2026-12-05 20:00:00+00'),
  ('7ab10000-0000-0000-0000-00000000001b', 'tab', 5.40, 'paid', false, '2026-12-11 21:00:00+00', '2026-12-11 21:00:00+00'),
  -- ...1c: the same, but the app payment was 1.00 short: 1.00 of the old drinks is still owed
  ('7ab10000-0000-0000-0000-00000000001c', 'tab', 18.00, 'paid', false, '2026-12-05 20:00:00+00', '2026-12-05 20:00:00+00'),
  ('7ab10000-0000-0000-0000-00000000001c', 'tab', 5.40, 'paid', false, '2026-12-11 21:00:00+00', '2026-12-11 21:00:00+00'),
  -- ...1d: 9.00 of drinks on the 5th, paid at the till on the evening of the 11th and the payment undone (as
  --        undo_tab_settlement leaves it: the payment voided, last_settled_at put back, and an "Undid" adjustment, below)
  ('7ab10000-0000-0000-0000-00000000001d', 'tab', 9.00, 'paid', false, '2026-12-05 20:00:00+00', '2026-12-05 20:00:00+00'),
  ('7ab10000-0000-0000-0000-00000000001d', 'cash', 9.00, 'voided', true, '2026-12-11 19:00:00+00', '2026-12-11 19:00:00+00'),
  -- ...1f: one drink on the evening of the 10th
  ('7ab10000-0000-0000-0000-00000000001f', 'tab', 5.40, 'paid', false, '2026-12-10 21:00:00+00', '2026-12-10 21:00:00+00'),
  -- ...1e: rung at 22:00 on the 10th, replayed from the till's queue at 09:00 on the 11th
  ('7ab10000-0000-0000-0000-00000000001e', 'tab', 5.40, 'paid', false, '2026-12-10 22:00:00+00', '2026-12-11 09:00:00+00'),
  -- ...24: one drink on the 9th (taken off the tab in section B)
  ('7ab10000-0000-0000-0000-000000000024', 'tab', 5.40, 'paid', false, '2026-12-09 21:00:00+00', '2026-12-09 21:00:00+00');

insert into tab_payments (member_id, amount, stripe_payment_intent_id, created_at) values
  ('7ab10000-0000-0000-0000-000000000014', 6.00, 'pi_test_tab_auto_block_part', '2026-12-11 12:00:00+00'),
  ('7ab10000-0000-0000-0000-00000000001a', 18.00, 'pi_test_tab_auto_block_full', '2026-12-08 12:00:00+00'),
  ('7ab10000-0000-0000-0000-00000000001c', 17.00, 'pi_test_tab_auto_block_short', '2026-12-08 12:00:00+00');

insert into tab_adjustments (member_id, amount, reason, staff_id, created_at) values
  ('7ab10000-0000-0000-0000-000000000015', 4.00, 'test: added on the 11th', '7ab10000-0000-0000-0000-0000000000e2', '2026-12-11 12:00:00+00'),
  ('7ab10000-0000-0000-0000-000000000016', 4.00, 'test: added on the 1st', '7ab10000-0000-0000-0000-0000000000e2', '2026-12-01 12:00:00+00'),
  -- a reduction is not something owed: it never makes a tab "old"
  ('7ab10000-0000-0000-0000-000000000015', -1.00, 'test: taken off on the 1st', '7ab10000-0000-0000-0000-0000000000e2', '2026-12-01 12:00:00+00'),
  ('7ab10000-0000-0000-0000-00000000001b', -18.00, 'test: written off on the 9th', '7ab10000-0000-0000-0000-0000000000e2', '2026-12-09 12:00:00+00'),
  -- the row undo_tab_settlement writes: money put BACK on the tab, not new debt
  ('7ab10000-0000-0000-0000-00000000001d', 9.00, 'Undid cash tab payment of £9.00 taken at 19:00', '7ab10000-0000-0000-0000-0000000000e2', '2026-12-11 19:05:00+00');

update members
   set tab_blocked = true, tab_blocked_at = now() - interval '3 days',
       tab_blocked_by = '7ab10000-0000-0000-0000-0000000000e2'
 where id in ('7ab10000-0000-0000-0000-000000000003', '7ab10000-0000-0000-0000-000000000025');

insert into auditlog.staff_sessions (staff_id, device, till_id, token_hash, trust) values
  ('7ab10000-0000-0000-0000-0000000000e2', '7ab10000-0000-0000-0000-0000000000d1', 'till-9',
   sha256(convert_to('tok-kim', 'utf8')), 'pin'),
  ('7ab10000-0000-0000-0000-0000000000e1', '7ab10000-0000-0000-0000-0000000000d1', 'till-9',
   sha256(convert_to('tok-nikki', 'utf8')), 'pin');

-- undo_tab_settlement refuses once today is closed; audit.test.sql may
-- have closed it.
delete from z_reports where report_date = ((now() at time zone 'UTC') - interval '6 hours')::date;

select count(*) as failures_before from auditlog.failures \gset

-- ── A. The block ─────────────────────────────────────────────────────────

select pg_temp.ok(not has_function_privilege('authenticated', 'auto_block_outstanding_tabs(timestamptz)', 'execute')
              and not has_function_privilege('anon', 'auto_block_outstanding_tabs(timestamptz)', 'execute'),
  'a till, a member or an anonymous caller cannot run the block');
select pg_temp.ok((select count(*) = 1 and min(pronargs) = 1 from pg_proc
                    where proname = 'auto_block_outstanding_tabs' and pronamespace = 'public'::regnamespace),
  'there is exactly one auto_block_outstanding_tabs: no zero-argument overload left open');
select pg_temp.ok(not has_function_privilege('authenticated', 'run_tab_auto_block_dec_2026(date)', 'execute')
              and not has_function_privilege('anon', 'run_tab_auto_block_dec_2026(date)', 'execute'),
  'nor the one-off run that the migration makes');

-- Nothing is scheduled: the block runs once, as the migration is applied.
select pg_temp.ok(not exists (select 1 from cron.job where jobname = 'tab-auto-block-dec-2026'),
  'no job named tab-auto-block-dec-2026 is scheduled');

-- The marker that makes the run one-shot is the database's alone.
select pg_temp.ok((select relrowsecurity from pg_class where oid = 'public.tab_auto_block_runs'::regclass)
              and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'tab_auto_block_runs'),
  'the run marker has row security on and no policy letting anyone in');
select pg_temp.ok(not has_table_privilege('anon', 'public.tab_auto_block_runs', 'select, insert, update, delete, truncate')
              and not has_table_privilege('authenticated', 'public.tab_auto_block_runs', 'select, insert, update, delete, truncate'),
  'a till, a member or an anonymous caller has no rights on the run marker');

-- local-db.sh applies the migration, and the migration makes the run. On a
-- day between 11 and 31 December 2026 that run (on an empty members table,
-- blocking nobody) leaves the marker behind; on any other day it leaves
-- nothing. Start from the second state either way: a database on which
-- the block has not been run. (Rolled back with everything else.)
select pg_temp.caller('database');
delete from tab_auto_block_runs;

select pg_temp.caller('till', 'GET', '/tab_auto_block_runs', 'tok-kim');
select pg_temp.ok(pg_temp.refused($sql$select * from tab_auto_block_runs$sql$),
  'a till cannot read the run marker');
select pg_temp.ok(pg_temp.refused($sql$insert into tab_auto_block_runs (id) values ('tab-auto-block-dec-2026')$sql$),
  'nor write it (which would stop the block from ever running)');
select pg_temp.ok(pg_temp.refused($sql$delete from tab_auto_block_runs$sql$),
  'nor remove it (which would let the block run again)');

-- Run on a day outside 11-31 December 2026: blocks nobody, and does not
-- use up the one run.
select pg_temp.caller('database');
select pg_temp.ok(run_tab_auto_block_dec_2026(date '2026-12-10') = 0, 'on 10 December (before the deadline has passed) the run blocks nobody');
select pg_temp.ok((select not tab_blocked from members where id = '7ab10000-0000-0000-0000-000000000001'),
  'and the tab is untouched');

select pg_temp.ok(run_tab_auto_block_dec_2026(date '2027-01-01') = 0, 'on New Year''s Day the run blocks nobody');
select pg_temp.ok(not exists (select 1 from members where id::text like '7ab10000-%' and tab_block_auto),
  'and no tab is touched');

select pg_temp.ok(run_tab_auto_block_dec_2026(date '2027-12-11') = 0, 'a year late (a database rebuilt from its migrations) the run blocks nobody');
select pg_temp.ok(not exists (select 1 from members where id::text like '7ab10000-%' and tab_block_auto),
  'and no tab is touched');
select pg_temp.ok(not exists (select 1 from tab_auto_block_runs),
  'a run outside the dates leaves no marker');

-- The last day it will still act, tried and taken back.
savepoint last_day;
select pg_temp.caller('database');
select pg_temp.ok(run_tab_auto_block_dec_2026(date '2026-12-31') >= 15, 'the run still acts on 31 December 2026');
rollback to savepoint last_day;
select pg_temp.ok(not exists (select 1 from members where id::text like '7ab10000-%' and tab_block_auto)
              and not exists (select 1 from tab_auto_block_runs),
  'setup: that trial run was taken back');

-- The real run. An earlier statement in the same transaction has already
-- asked "who is calling?" (as an earlier statement of a migration might):
-- the run must still be recorded under its own name, and what follows it
-- must not be.
select pg_temp.caller('database');
update members set notes = 'before the run' where id = '7ab10000-0000-0000-0000-000000000002';
select run_tab_auto_block_dec_2026(date '2026-12-11') as blocked_count \gset
update members set notes = 'after the run' where id = '7ab10000-0000-0000-0000-000000000002';
select pg_temp.ok(:blocked_count >= (select count(*) from members where id::text like '7ab10000-%' and tab_block_auto)
              and (select count(*) from members where id::text like '7ab10000-%' and tab_block_auto) >= 15,
  'the run reports how many tabs it blocked');
select pg_temp.ok((select count(*) = 1 and min(blocked) = :blocked_count and min(id) = 'tab-auto-block-dec-2026'
                     from tab_auto_block_runs),
  'and leaves its marker, with the count');
select pg_temp.ok((select count(*) = 2 and bool_and(l.via not like 'cron:%')
                     from auditlog.log l
                    where l.table_name = 'members' and l.row_pk = '7ab10000-0000-0000-0000-000000000002'
                      and l.action = 'update' and l.changed @> array['notes']),
  'work done before and after the run in the same transaction is not recorded as the run''s');

select pg_temp.ok((select tab_blocked and tab_block_auto and tab_blocked_at is not null and tab_blocked_by is null
                     from members where id = '7ab10000-0000-0000-0000-000000000001'),
  'a balance with no orders or adjustments behind it is blocked, marked automatic, with nobody named');
select pg_temp.ok((select not tab_blocked and not tab_block_auto
                     from members where id = '7ab10000-0000-0000-0000-000000000002'),
  'a zero balance is left alone');
select pg_temp.ok((select tab_blocked and not tab_block_auto
                          and tab_blocked_by = '7ab10000-0000-0000-0000-0000000000e2'
                          and tab_blocked_at < now() - interval '2 days'
                     from members where id = '7ab10000-0000-0000-0000-000000000003'),
  'a block set by staff is left exactly as it was');
select pg_temp.ok(exists (
    select 1 from auditlog.log l
     where l.table_name = 'members' and l.row_pk = '7ab10000-0000-0000-0000-000000000001' and l.action = 'update'
       and l.actor = 'database' and l.via = 'cron:tab-auto-block-dec-2026'
       and l.changed @> array['tab_blocked', 'tab_block_auto']
       and (l.new_data ->> 'tab_block_auto')::boolean),
  'the log records the block as made by the automatic run');

-- Old debt is blocked...
select pg_temp.ok((select tab_blocked and tab_block_auto from members where id = '7ab10000-0000-0000-0000-000000000012'),
  'a tab with a drink from before the cut-off and newer drinks is blocked');
select pg_temp.ok((select tab_blocked and tab_block_auto and tab_balance = 15.00
                     from members where id = '7ab10000-0000-0000-0000-000000000013'),
  'an old tab part paid at the till on the 11th is still blocked');
select pg_temp.ok((select tab_blocked and tab_block_auto and tab_balance = 12.00
                     from members where id = '7ab10000-0000-0000-0000-000000000014'),
  'an old tab part paid from the member app on the 11th is still blocked');
select pg_temp.ok((select tab_blocked and tab_block_auto from members where id = '7ab10000-0000-0000-0000-000000000016'),
  'an amount added to a tab before the cut-off counts as old debt');
select pg_temp.ok((select tab_blocked and tab_block_auto from members where id = '7ab10000-0000-0000-0000-000000000018'),
  'the last drink of the 10th''s trading day (05:59:59 on the 11th) is old debt');
select pg_temp.ok((select tab_blocked and tab_block_auto from members where id = '7ab10000-0000-0000-0000-00000000001c'),
  'an old tab the member app paid all but 1.00 of still has old debt on it, whatever was bought since');
select pg_temp.ok((select tab_blocked and tab_block_auto from members where id = '7ab10000-0000-0000-0000-00000000001d'),
  'an old tab whose payment on the 11th was undone is old debt again: the amount put back is not a new drink');
select pg_temp.ok((select tab_blocked and tab_block_auto from members where id = '7ab10000-0000-0000-0000-00000000001f'),
  'a drink bought on the evening of the 10th and not paid by end of play is old debt');
select pg_temp.ok((select tab_blocked and tab_block_auto from members where id = '7ab10000-0000-0000-0000-00000000001e'),
  'a drink rung before the cut-off that only reached the database after it is old debt: it counts from when it was bought');
-- ...a tab run up only since the cut-off is not.
select pg_temp.ok((select not tab_blocked and not tab_block_auto and tab_blocked_at is null
                     from members where id = '7ab10000-0000-0000-0000-000000000011'),
  'a tab opened only at or after 06:00 UTC on the 11th is not blocked');
select pg_temp.ok((select not tab_blocked and not tab_block_auto from members where id = '7ab10000-0000-0000-0000-000000000015'),
  'nor one that is only an amount added since the cut-off (an older reduction does not count)');
select pg_temp.ok((select not tab_blocked and not tab_block_auto from members where id = '7ab10000-0000-0000-0000-000000000017'),
  'nor one paid off in full on the 11th and run up again since');
select pg_temp.ok((select not tab_blocked and not tab_block_auto from members where id = '7ab10000-0000-0000-0000-000000000019'),
  'nor one whose only older drink was taken off the tab');
-- However the old tab was cleared: only a full settle at the till stamps
-- last_settled_at, so the rule cannot lean on it.
select pg_temp.ok((select not tab_blocked and not tab_block_auto from members where id = '7ab10000-0000-0000-0000-00000000001a'),
  'nor one whose old drinks were paid off in full from the member app, with one drink since the cut-off');
select pg_temp.ok((select not tab_blocked and not tab_block_auto from members where id = '7ab10000-0000-0000-0000-00000000001b'),
  'nor one whose old drinks were cleared by an adjustment, with one drink since the cut-off');

-- A second run does nothing.
select pg_temp.ok(run_tab_auto_block_dec_2026(date '2026-12-12') = 0, 'run again the next day it blocks nobody');
select pg_temp.ok(auto_block_outstanding_tabs(timestamptz '2026-12-11 06:00:00+00') = 0, 'running the block again changes nothing');

-- Run by hand with no cutoff it is the plain rule: everything owing.
select pg_temp.ok(auto_block_outstanding_tabs() >= 6, 'run by hand with no cutoff, it blocks every tab still owing');
select pg_temp.ok((select bool_and(tab_blocked and tab_block_auto and tab_blocked_by is null) from members
                    where id in ('7ab10000-0000-0000-0000-000000000011', '7ab10000-0000-0000-0000-000000000015',
                                 '7ab10000-0000-0000-0000-000000000017', '7ab10000-0000-0000-0000-000000000019',
                                 '7ab10000-0000-0000-0000-00000000001a', '7ab10000-0000-0000-0000-00000000001b')),
  'including the tabs opened since the cut-off');
select pg_temp.ok((select not tab_blocked and not tab_block_auto
                     from members where id = '7ab10000-0000-0000-0000-000000000002'),
  'still not a zero balance');
select pg_temp.ok((select tab_blocked and not tab_block_auto
                          and tab_blocked_by = '7ab10000-0000-0000-0000-0000000000e2'
                          and tab_blocked_at < now() - interval '2 days'
                     from members where id = '7ab10000-0000-0000-0000-000000000003'),
  'and still not a tab staff blocked');
select pg_temp.ok(auto_block_outstanding_tabs() = 0, 'and run by hand again it changes nothing');

-- ── B. Self-lifting ──────────────────────────────────────────────────────

-- A part payment does not lift it.
select pg_temp.caller('till', 'POST', '/rpc/settle_tab', 'tok-kim');
select settle_tab('7ab10000-0000-0000-0000-000000000004', 5.00, 'cash', 'till-9', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked and tab_block_auto and tab_balance = 15.00
                     from members where id = '7ab10000-0000-0000-0000-000000000004'),
  'a part payment leaves an automatic block in place');

-- A full payment lifts it, taken by someone who may NOT unblock tabs: the
-- unblock guard is column-specific and settle_tab never names tab_blocked.
select pg_temp.caller('till', 'POST', '/rpc/settle_tab', 'tok-kim');
select settle_tab('7ab10000-0000-0000-0000-000000000001', 12.50, 'card', 'till-9', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select pg_temp.ok((select not tab_blocked and not tab_block_auto and tab_blocked_at is null and tab_blocked_by is null
                          and tab_auto_unblocked_at is not null and tab_balance = 0
                     from members where id = '7ab10000-0000-0000-0000-000000000001'),
  'a full payment lifts an automatic block');
select pg_temp.ok(exists (
    select 1 from auditlog.log l
     where l.table_name = 'members' and l.row_pk = '7ab10000-0000-0000-0000-000000000001' and l.action = 'update'
       and l.actor = 'till' and l.staff_id = '7ab10000-0000-0000-0000-0000000000e2'
       and l.changed @> array['tab_balance', 'tab_blocked', 'tab_block_auto', 'tab_auto_unblocked_at']
       and (l.new_data ->> 'tab_blocked') = 'false'),
  'the log records the lift, against whoever took the payment');

-- Firing order is what makes the three rules below hold. Postgres fires
-- same-kind triggers in name order.
select pg_temp.ok(
  (select array_agg(tgname::text order by tgname) from pg_trigger
    where tgrelid = 'public.members'::regclass and not tgisinternal
      and tgname in ('aa_audit_guard_fields', 'members_guard_tab_unblock', 'members_tab_auto_unblock'))
  = array['aa_audit_guard_fields', 'members_guard_tab_unblock', 'members_tab_auto_unblock'],
  'the self-lifting trigger fires after the protected-fields guard and after the unblock guard');
select pg_temp.ok(not exists (
    select 1 from pg_trigger
     where tgrelid = 'public.members'::regclass and not tgisinternal
       and (tgtype & 1) = 1 and (tgtype & 2) = 2 and (tgtype & 16) = 16 and (tgtype & 64) = 0
       and tgname > 'members_tab_auto_unblock'),
  'and no other BEFORE UPDATE trigger on members fires after it');

-- A full payment does NOT lift a block set by staff.
select pg_temp.caller('till', 'POST', '/rpc/settle_tab', 'tok-kim');
select settle_tab('7ab10000-0000-0000-0000-000000000003', 8.00, 'cash', 'till-9', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked and not tab_block_auto and tab_balance = 0 and tab_auto_unblocked_at is null
                     from members where id = '7ab10000-0000-0000-0000-000000000003'),
  'paying off a tab staff blocked leaves it blocked');

-- Block pressed at a till whose screen still showed the member unblocked
-- (the exact UPDATE setTabBlocked in src/lib/tabs.js sends). The row was
-- already blocked automatically; a member of staff has now put their name
-- to the block, so it is theirs: a hand block, which payment does not lift.
select pg_temp.caller('till', 'PATCH', '/members', 'tok-kim');
update members
   set tab_blocked = true, tab_blocked_at = now(), tab_blocked_by = '7ab10000-0000-0000-0000-0000000000e2'
 where id = '7ab10000-0000-0000-0000-000000000021';
select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked and not tab_block_auto
                          and tab_blocked_by = '7ab10000-0000-0000-0000-0000000000e2' and tab_balance = 7.50
                     from members where id = '7ab10000-0000-0000-0000-000000000021'),
  'a member of staff blocking an automatically blocked tab makes it a hand block');
select pg_temp.caller('till', 'POST', '/rpc/settle_tab', 'tok-kim');
select settle_tab('7ab10000-0000-0000-0000-000000000021', 7.50, 'cash', 'till-9', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked and not tab_block_auto and tab_balance = 0 and tab_auto_unblocked_at is null
                          and tab_blocked_by = '7ab10000-0000-0000-0000-0000000000e2'
                     from members where id = '7ab10000-0000-0000-0000-000000000021'),
  'and paying it off then leaves it blocked, for Admin or Nikki to lift');

-- The same button on a member who is not blocked at all.
select pg_temp.caller('till', 'PATCH', '/members', 'tok-kim');
update members
   set tab_blocked = true, tab_blocked_at = now(), tab_blocked_by = '7ab10000-0000-0000-0000-0000000000e2'
 where id = '7ab10000-0000-0000-0000-000000000026';
select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked and not tab_block_auto and tab_blocked_by = '7ab10000-0000-0000-0000-0000000000e2'
                     from members where id = '7ab10000-0000-0000-0000-000000000026'),
  'a till blocking a tab by hand makes a hand block, not an automatic one');

-- A card payment from the member app (the Stripe webhook, service side).
select record_tab_payment('7ab10000-0000-0000-0000-000000000005', 6.00, 'pi_test_tab_auto_block');
select pg_temp.ok((select not tab_blocked and not tab_block_auto and tab_auto_unblocked_at is not null
                     from members where id = '7ab10000-0000-0000-0000-000000000005'),
  'a member-app payment that clears the tab lifts an automatic block');

-- An adjustment to zero lifts it too (known and accepted: it is audited).
select pg_temp.caller('till', 'POST', '/rpc/adjust_tab_balance', 'tok-kim');
select adjust_tab_balance('7ab10000-0000-0000-0000-00000000000a', -5.00);
select pg_temp.caller('database');
select pg_temp.ok((select not tab_blocked and not tab_block_auto
                     from members where id = '7ab10000-0000-0000-0000-00000000000a'),
  'adjusting an automatically blocked tab to zero lifts the block');

-- ...but not a block set by staff.
select pg_temp.caller('till', 'POST', '/rpc/adjust_tab_balance', 'tok-kim');
select adjust_tab_balance('7ab10000-0000-0000-0000-000000000025', -5.00);
select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked and not tab_block_auto and tab_balance = 0 and tab_auto_unblocked_at is null
                          and tab_blocked_by = '7ab10000-0000-0000-0000-0000000000e2'
                     from members where id = '7ab10000-0000-0000-0000-000000000025'),
  'adjusting a tab staff blocked to zero leaves it blocked');

-- Taking the only drink off an automatically blocked tab, the way the
-- Tabs page does it (voidTabOrder in src/lib/tabs.js): the order is marked
-- voided, then the balance is brought down by its total.
select pg_temp.ok((select tab_blocked and tab_block_auto and tab_balance = 5.40
                     from members where id = '7ab10000-0000-0000-0000-000000000024'),
  'setup: the tab with one old drink is automatically blocked');
select pg_temp.caller('till', 'PATCH', '/orders', 'tok-kim');
update orders set status = 'voided'
 where member_id = '7ab10000-0000-0000-0000-000000000024' and payment_method = 'tab';
select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked and tab_block_auto from members where id = '7ab10000-0000-0000-0000-000000000024'),
  'marking the drink voided does not by itself lift the block');
select pg_temp.caller('till', 'POST', '/rpc/adjust_tab_balance', 'tok-kim');
select adjust_tab_balance('7ab10000-0000-0000-0000-000000000024', -5.40);
select pg_temp.caller('database');
select pg_temp.ok((select not tab_blocked and not tab_block_auto and tab_balance = 0 and tab_auto_unblocked_at is not null
                     from members where id = '7ab10000-0000-0000-0000-000000000024'),
  'removing the last drink from an automatically blocked tab lifts the block');

-- A till talking to the table directly gets nowhere.
select pg_temp.caller('till', 'PATCH', '/members', 'tok-kim');
select pg_temp.ok(pg_temp.refused(
  $sql$update members set tab_blocked = false where id = '7ab10000-0000-0000-0000-000000000008'$sql$),
  'a till''s direct UPDATE of tab_blocked = false is still refused');
select pg_temp.ok(pg_temp.refused(
  $sql$update members set tab_block_auto = false where id = '7ab10000-0000-0000-0000-000000000008'$sql$),
  'a till cannot clear tab_block_auto directly');
select pg_temp.ok(pg_temp.refused(
  $sql$update members set tab_block_auto = true where id = '7ab10000-0000-0000-0000-000000000002'$sql$),
  'a till cannot set tab_block_auto directly');
-- Undo decides whether to put a block back from tab_auto_unblocked_at
-- (member ...01 has one: its block lifted above). A till that could blank
-- it could settle, blank it, undo, and keep the tab open.
select pg_temp.ok(pg_temp.refused(
  $sql$update members set tab_auto_unblocked_at = null where id = '7ab10000-0000-0000-0000-000000000001'$sql$),
  'a till cannot rewrite when a tab unblocked itself');
select pg_temp.ok(not pg_temp.refused(
  $sql$update members set tab_block_auto = true, notes = 'unchanged flag re-sent' where id = '7ab10000-0000-0000-0000-000000000008'$sql$),
  're-sending the flag unchanged is not refused');
-- The protected-fields guard puts a directly written balance back BEFORE
-- the self-lifting trigger looks at it.
update members set tab_balance = 0 where id = '7ab10000-0000-0000-0000-000000000008';
select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked and tab_block_auto and tab_balance = 7.00
                     from members where id = '7ab10000-0000-0000-0000-000000000008'),
  'a till writing tab_balance = 0 directly neither changes the balance nor lifts the block');

-- A statement from the app's own code that happens to list tab_blocked as
-- well: the guard judges what the statement asked for (still blocked) and
-- only then does the trigger lift it. With the triggers in the other
-- order this would be refused as a till unblocking a tab.
select pg_temp.caller('till', 'POST', '/rpc/settle_tab', 'tok-kim');
select pg_temp.ok(not pg_temp.refused(
  $sql$update members set tab_balance = 0, tab_blocked = tab_blocked where id = '7ab10000-0000-0000-0000-000000000009'$sql$),
  'a clearing statement that also lists tab_blocked is not refused');
select pg_temp.caller('database');
select pg_temp.ok((select not tab_blocked and not tab_block_auto
                     from members where id = '7ab10000-0000-0000-0000-000000000009'),
  'and the automatic block lifts');

-- Lifting an automatic block early is Admin's or Nikki's call, as for any block.
select pg_temp.caller('till', 'POST', '/rpc/unblock_tab', 'tok-kim');
select pg_temp.ok(pg_temp.refused($sql$select unblock_tab('7ab10000-0000-0000-0000-000000000007')$sql$),
  'staff who may not unblock cannot lift an automatic block early');
select pg_temp.caller('till', 'POST', '/rpc/unblock_tab', 'tok-nikki');
select unblock_tab('7ab10000-0000-0000-0000-000000000007');
select pg_temp.caller('database');
select pg_temp.ok((select not tab_blocked and not tab_block_auto and tab_auto_unblocked_at is null and tab_balance = 4.00
                     from members where id = '7ab10000-0000-0000-0000-000000000007'),
  'Nikki''s unblock clears the automatic flag (and is not recorded as a self-lift)');

-- The run is one-shot. ...07 still owes 4.00 from before the cut-off, and
-- Nikki has chosen to unblock it: a second run (the migration applied
-- again, a database restored and re-migrated) must not overrule her. The
-- plain function is not held back by the marker: run by hand it would
-- block the tab again, which is what running it by hand means.
select pg_temp.ok(run_tab_auto_block_dec_2026(date '2026-12-12') = 0,
  'a second run blocks nobody, although a tab unblocked early still owes old debt');
select pg_temp.ok((select not tab_blocked and not tab_block_auto and tab_balance = 4.00
                     from members where id = '7ab10000-0000-0000-0000-000000000007'),
  'and the tab Nikki unblocked stays unblocked');
select pg_temp.ok((select count(*) = 1 from tab_auto_block_runs), 'and there is still one marker');
savepoint by_hand;
select pg_temp.ok(auto_block_outstanding_tabs(timestamptz '2026-12-11 06:00:00+00') >= 1,
  'the block function itself, run by hand, is not held back by the marker');
select pg_temp.ok((select tab_blocked and tab_block_auto from members where id = '7ab10000-0000-0000-0000-000000000007'),
  'and blocks that tab again');
rollback to savepoint by_hand;

-- ── C. Undo ──────────────────────────────────────────────────────────────

-- The settlement that lifted an automatic block is undone: the block goes back.
select pg_temp.caller('till', 'POST', '/rpc/settle_tab', 'tok-kim');
select settle_tab('7ab10000-0000-0000-0000-000000000006', 9.00, 'cash', 'till-9', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select pg_temp.ok((select not tab_blocked from members where id = '7ab10000-0000-0000-0000-000000000006'),
  'setup: the payment lifted the block');
select id as lifting_order from orders
 where member_id = '7ab10000-0000-0000-0000-000000000006' and is_tab_settlement and status = 'paid' \gset
select pg_temp.caller('till', 'POST', '/rpc/undo_tab_settlement', 'tok-kim');
select undo_tab_settlement(:'lifting_order', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked and tab_block_auto and tab_blocked_at is not null and tab_blocked_by is null
                          and tab_auto_unblocked_at is null and tab_balance = 9.00
                     from members where id = '7ab10000-0000-0000-0000-000000000006'),
  'undoing the payment that lifted an automatic block puts the block back');

-- Undo puts a block back ONLY when the payment undone is the one that
-- lifted it. Here the block lifted an hour ago on one payment; the member
-- has since run up a new tab, settled it and had THAT payment undone.
-- (Everything in this file happens at one now(), so the first payment and
-- its lift are moved an hour back, as the database.)
select pg_temp.caller('till', 'POST', '/rpc/settle_tab', 'tok-kim');
select settle_tab('7ab10000-0000-0000-0000-000000000022', 6.00, 'cash', 'till-9', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select pg_temp.ok((select not tab_blocked and tab_auto_unblocked_at is not null
                     from members where id = '7ab10000-0000-0000-0000-000000000022'),
  'setup: the first payment lifted the block');
update orders set created_at = now() - interval '1 hour'
 where member_id = '7ab10000-0000-0000-0000-000000000022' and is_tab_settlement;
update members set tab_auto_unblocked_at = now() - interval '1 hour', tab_balance = 5.40
 where id = '7ab10000-0000-0000-0000-000000000022';
select pg_temp.caller('till', 'POST', '/rpc/settle_tab', 'tok-kim');
select settle_tab('7ab10000-0000-0000-0000-000000000022', 5.40, 'cash', 'till-9', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select id as later_order from orders
 where member_id = '7ab10000-0000-0000-0000-000000000022' and is_tab_settlement and status = 'paid'
 order by created_at desc limit 1 \gset
select pg_temp.caller('till', 'POST', '/rpc/undo_tab_settlement', 'tok-kim');
select undo_tab_settlement(:'later_order', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select pg_temp.ok((select not tab_blocked and not tab_block_auto and tab_balance = 5.40
                     from members where id = '7ab10000-0000-0000-0000-000000000022'),
  'undoing a later payment, not the one that lifted the block, does not put the block back');

-- The payment lifted the block, then staff blocked the tab by hand, then
-- the payment is undone: the block is theirs and stays theirs.
select pg_temp.caller('till', 'POST', '/rpc/settle_tab', 'tok-kim');
select settle_tab('7ab10000-0000-0000-0000-000000000023', 6.00, 'cash', 'till-9', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('till', 'PATCH', '/members', 'tok-kim');
update members
   set tab_blocked = true, tab_blocked_at = now(), tab_blocked_by = '7ab10000-0000-0000-0000-0000000000e2'
 where id = '7ab10000-0000-0000-0000-000000000023';
select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked and not tab_block_auto and tab_auto_unblocked_at is not null and tab_balance = 0
                     from members where id = '7ab10000-0000-0000-0000-000000000023'),
  'setup: lifted by the payment, then blocked by hand');
select id as handblock_order from orders
 where member_id = '7ab10000-0000-0000-0000-000000000023' and is_tab_settlement and status = 'paid' \gset
select pg_temp.caller('till', 'POST', '/rpc/undo_tab_settlement', 'tok-kim');
select undo_tab_settlement(:'handblock_order', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked and not tab_block_auto and tab_balance = 6.00
                          and tab_blocked_by = '7ab10000-0000-0000-0000-0000000000e2'
                     from members where id = '7ab10000-0000-0000-0000-000000000023'),
  'undo does not turn a hand block set after the lift into an automatic one');

-- Undoing a payment on a tab staff blocked leaves it as staff left it.
select id as manual_order from orders
 where member_id = '7ab10000-0000-0000-0000-000000000003' and is_tab_settlement and status = 'paid' \gset
select pg_temp.caller('till', 'POST', '/rpc/undo_tab_settlement', 'tok-kim');
select undo_tab_settlement(:'manual_order', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked and not tab_block_auto and tab_balance = 8.00
                     from members where id = '7ab10000-0000-0000-0000-000000000003'),
  'undo on a staff-blocked tab: still blocked, still not automatic');

-- Undoing an ordinary payment blocks nobody.
insert into members (id, name, membership_number, tab_balance)
values ('7ab10000-0000-0000-0000-00000000000b', 'Never Blocked', 'T-AB-11', 6.00);
select pg_temp.caller('till', 'POST', '/rpc/settle_tab', 'tok-kim');
select settle_tab('7ab10000-0000-0000-0000-00000000000b', 6.00, 'card', 'till-9', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select id as plain_order from orders
 where member_id = '7ab10000-0000-0000-0000-00000000000b' and is_tab_settlement and status = 'paid' \gset
select pg_temp.caller('till', 'POST', '/rpc/undo_tab_settlement', 'tok-kim');
select undo_tab_settlement(:'plain_order', '7ab10000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select pg_temp.ok((select not tab_blocked and not tab_block_auto and tab_balance = 6.00
                     from members where id = '7ab10000-0000-0000-0000-00000000000b'),
  'undoing an ordinary payment does not block the tab');

-- ── D. The audit layer is undisturbed ────────────────────────────────────

select pg_temp.ok((select count(*) from auditlog.failures) = :failures_before,
  'no audit capture or guard failures were recorded');
select pg_temp.ok(auditlog.manifest() = (select digest from auditlog.manifests order by id desc limit 1),
  'the audit layer''s own code is unchanged, so no manifest re-acceptance is needed');

rollback;
