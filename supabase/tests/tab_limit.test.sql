-- Tests for 20261208120000_tab_limit.sql: per-member tab limits, who may
-- set them, and the PIN-verified-session rule on unblock_tab.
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

-- The error this statement raises, or NULL when it ran. (Runs as whoever
-- pg_temp.caller last became.)
create function pg_temp.refusal(p_sql text) returns text language plpgsql as $$
begin
  execute p_sql;
  return null;
exception when others then
  return sqlerrm;
end $$;

-- Become a caller the way PostgREST would present one. auditlog.ctx()
-- caches who is calling for the whole transaction, so the cache is cleared
-- on every switch.
--   'database'  no request at all: the SQL editor, a migration, a cron job
--   'till'      the test till device, optionally with a staff session token
--   'member'    a signed-in member-app user (authenticated, not a till)
--   'anon'      nobody signed in at all
create function pg_temp.caller(p_who text, p_method text default null, p_path text default null, p_token text default null)
returns void language plpgsql as $$
declare
  v_role text := case p_who when 'anon' then 'anon' else 'authenticated' end;
  v_sub text := case p_who
    when 'till' then '7ab20000-0000-0000-0000-0000000000d1'
    when 'member' then '7ab20000-0000-0000-0000-0000000000d2' end;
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
    (jsonb_build_object('role', v_role)
     || case when v_sub is null then '{}'::jsonb else jsonb_build_object('sub', v_sub) end)::text, true);
  perform set_config('request.headers',
    (jsonb_build_object('user-agent', 'TestBrowser/1.0', 'cf-connecting-ip', '203.0.113.40', 'x-app-build', 'test123')
     || case when p_token is null then '{}'::jsonb else jsonb_build_object('x-staff-session', p_token) end)::text, true);
  perform set_config('request.method', p_method, true);
  perform set_config('request.path', p_path, true);
  perform set_config('role', v_role, true);
end $$;

-- ── Setup (as the database) ──────────────────────────────────────────────

insert into auth.users (id) values
  ('7ab20000-0000-0000-0000-0000000000d1'),
  ('7ab20000-0000-0000-0000-0000000000d2');
insert into till_devices (auth_user_id, till_id, name)
values ('7ab20000-0000-0000-0000-0000000000d1', 'till-8', 'Tab limit test till');

-- Nikki may unblock and set limits and has a PIN. Kim has a PIN but not
-- the permission. "Admin" has the permission but has never set a PIN.
insert into members (id, name, membership_number, membership_tier, can_unblock_tabs) values
  ('7ab20000-0000-0000-0000-0000000000e1', 'Nikki Limit Test', 'T-TL-N', 'staff', true),
  ('7ab20000-0000-0000-0000-0000000000e2', 'Kim Limit Test', 'T-TL-K', 'staff', false),
  ('7ab20000-0000-0000-0000-0000000000e3', 'Admin No Pin Test', 'T-TL-A', 'staff', true);
update members set pin_hash = crypt('4321', gen_salt('bf', 4))
 where id in ('7ab20000-0000-0000-0000-0000000000e1', '7ab20000-0000-0000-0000-0000000000e2');

insert into members (id, name, membership_number, tab_balance) values
  ('7ab20000-0000-0000-0000-000000000001', 'Has A Limit', 'T-TL-01', 8.00),
  ('7ab20000-0000-0000-0000-000000000002', 'No Limit', 'T-TL-02', 0),
  ('7ab20000-0000-0000-0000-000000000003', 'Blocked By Staff', 'T-TL-03', 4.00),
  ('7ab20000-0000-0000-0000-000000000004', 'Blocked By Staff Too', 'T-TL-04', 4.00);

update members
   set tab_blocked = true, tab_blocked_at = now() - interval '3 days',
       tab_blocked_by = '7ab20000-0000-0000-0000-0000000000e2'
 where id in ('7ab20000-0000-0000-0000-000000000003', '7ab20000-0000-0000-0000-000000000004');

-- Staff sessions on the test till. 'pin' = this database checked the PIN;
-- 'claimed' = the till only says a PIN was accepted.
insert into auditlog.staff_sessions (staff_id, device, till_id, token_hash, trust) values
  ('7ab20000-0000-0000-0000-0000000000e1', '7ab20000-0000-0000-0000-0000000000d1', 'till-8',
   sha256(convert_to('tl-nikki', 'utf8')), 'pin'),
  ('7ab20000-0000-0000-0000-0000000000e1', '7ab20000-0000-0000-0000-0000000000d1', 'till-8',
   sha256(convert_to('tl-nikki-claimed', 'utf8')), 'claimed'),
  ('7ab20000-0000-0000-0000-0000000000e2', '7ab20000-0000-0000-0000-0000000000d1', 'till-8',
   sha256(convert_to('tl-kim', 'utf8')), 'pin'),
  ('7ab20000-0000-0000-0000-0000000000e3', '7ab20000-0000-0000-0000-0000000000d1', 'till-8',
   sha256(convert_to('tl-admin-nopin', 'utf8')), 'pin');

select count(*) as failures_before from auditlog.failures \gset

-- ── A. Who may call set_tab_limit at all ─────────────────────────────────

select pg_temp.ok(has_function_privilege('authenticated', 'set_tab_limit(uuid, numeric)', 'execute')
              and not has_function_privilege('anon', 'set_tab_limit(uuid, numeric)', 'execute'),
  'a till may call set_tab_limit; an anonymous caller may not');
-- The repo's rule for a function a till can call: it runs as its owner
-- with a fixed search_path (a restated function silently loses both).
select pg_temp.ok((select prosecdef and proconfig::text like '%search_path=%'
                     from pg_proc where oid = 'public.set_tab_limit(uuid, numeric)'::regprocedure),
  'set_tab_limit is security definer with a fixed search_path');

-- ── B. set_tab_limit ─────────────────────────────────────────────────────

-- Nikki, signed in with her PIN.
select pg_temp.caller('till', 'POST', '/rpc/set_tab_limit', 'tl-nikki');
select set_tab_limit('7ab20000-0000-0000-0000-000000000001', 10);
select pg_temp.caller('database');
select pg_temp.ok((select tab_limit = 10.00 from members where id = '7ab20000-0000-0000-0000-000000000001'),
  'Nikki can set a tab limit');
select pg_temp.ok(exists (
    select 1 from auditlog.log l
     where l.table_name = 'members' and l.row_pk = '7ab20000-0000-0000-0000-000000000001' and l.action = 'update'
       and l.actor = 'till' and l.staff_id = '7ab20000-0000-0000-0000-0000000000e1' and l.staff_trust = 'pin'
       and l.changed @> array['tab_limit'] and l.via = 'POST /rpc/set_tab_limit'
       and (l.new_data ->> 'tab_limit')::numeric = 10),
  'the log records the limit, against Nikki''s PIN-verified session');

-- Everyone else is refused, and told why.
select pg_temp.caller('till', 'POST', '/rpc/set_tab_limit', 'tl-kim');
select pg_temp.ok(pg_temp.refusal($sql$select set_tab_limit('7ab20000-0000-0000-0000-000000000001', 500)$sql$)
                  = 'Only Admin or Nikki can set a tab limit',
  'staff without the permission cannot set a tab limit');

select pg_temp.caller('till', 'POST', '/rpc/set_tab_limit', 'tl-nikki-claimed');
select pg_temp.ok(pg_temp.refusal($sql$select set_tab_limit('7ab20000-0000-0000-0000-000000000001', 500)$sql$)
                  = 'Only Admin or Nikki can set a tab limit',
  'a session whose PIN this database did not check (claimed) cannot set a tab limit, even as Nikki');

select pg_temp.caller('till', 'POST', '/rpc/set_tab_limit', 'tl-admin-nopin');
select pg_temp.ok(pg_temp.refusal($sql$select set_tab_limit('7ab20000-0000-0000-0000-000000000001', 500)$sql$)
                  = 'Only Admin or Nikki can set a tab limit',
  'a permitted staff member with no PIN set cannot set a tab limit');

select pg_temp.caller('till', 'POST', '/rpc/set_tab_limit');
select pg_temp.ok(pg_temp.refusal($sql$select set_tab_limit('7ab20000-0000-0000-0000-000000000001', 500)$sql$)
                  = 'Only Admin or Nikki can set a tab limit',
  'a till with nobody signed in cannot set a tab limit');

select pg_temp.caller('member', 'POST', '/rpc/set_tab_limit');
select pg_temp.ok(pg_temp.refusal($sql$select set_tab_limit('7ab20000-0000-0000-0000-000000000001', 500)$sql$)
                  = 'permission denied',
  'a member-app user cannot set a tab limit');

select pg_temp.caller('anon', 'POST', '/rpc/set_tab_limit');
select pg_temp.ok(pg_temp.refusal($sql$select set_tab_limit('7ab20000-0000-0000-0000-000000000001', 500)$sql$)
                  is not null,
  'an anonymous caller cannot set a tab limit');

select pg_temp.caller('database');
select pg_temp.ok((select tab_limit = 10.00 from members where id = '7ab20000-0000-0000-0000-000000000001'),
  'none of the refused attempts changed the limit');

-- What a limit may be.
select pg_temp.caller('till', 'POST', '/rpc/set_tab_limit', 'tl-nikki');
select pg_temp.ok(pg_temp.refusal($sql$select set_tab_limit('7ab20000-0000-0000-0000-000000000002', -1)$sql$)
                  = 'A tab limit cannot be less than zero',
  'a negative limit is refused');
select pg_temp.ok(pg_temp.refusal($sql$select set_tab_limit('7ab20000-0000-0000-0000-0000000000ff', 5)$sql$)
                  = 'Member not found',
  'a limit for a member who does not exist is refused');
select set_tab_limit('7ab20000-0000-0000-0000-000000000002', 0);
select pg_temp.caller('database');
select pg_temp.ok((select tab_limit = 0 from members where id = '7ab20000-0000-0000-0000-000000000002'),
  'a limit of zero is allowed (no tab at all)');

-- Removing a limit is the same call with NULL.
select pg_temp.caller('till', 'POST', '/rpc/set_tab_limit', 'tl-nikki');
select set_tab_limit('7ab20000-0000-0000-0000-000000000002', null);
select pg_temp.caller('database');
select pg_temp.ok((select tab_limit is null from members where id = '7ab20000-0000-0000-0000-000000000002'),
  'Nikki can remove a tab limit');

-- ── C. The guard: no other way in from a till ────────────────────────────

-- Straight at the table, even as Nikki with her PIN.
select pg_temp.caller('till', 'PATCH', '/members', 'tl-nikki');
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set tab_limit = 500 where id = '7ab20000-0000-0000-0000-000000000001'$sql$)
  = 'Only Admin or Nikki can set a tab limit',
  'a till cannot write tab_limit directly');
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set tab_limit = null where id = '7ab20000-0000-0000-0000-000000000001'$sql$)
  = 'Only Admin or Nikki can set a tab limit',
  'a till cannot clear tab_limit directly');
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set can_unblock_tabs = true where id = '7ab20000-0000-0000-0000-0000000000e2'$sql$)
  = 'Who can unblock tabs and set tab limits cannot be changed from the till',
  'a till cannot give anyone the unblock permission');
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set can_unblock_tabs = false where id = '7ab20000-0000-0000-0000-0000000000e1'$sql$)
  = 'Who can unblock tabs and set tab limits cannot be changed from the till',
  'a till cannot take the unblock permission away either');

-- Nor can a till get the permission by swapping member ids. A staff
-- session names its staff member by id only (auditlog.staff_sessions has
-- no foreign key to members), so whoever can move Nikki's row onto the id
-- their own session was opened for becomes Nikki without her PIN. Zed is
-- an ordinary staff member with a PIN-verified session of his own.
select pg_temp.caller('database');
insert into members (id, name, membership_number, membership_tier) values
  ('7ab20000-0000-0000-0000-0000000000f1', 'Zed Swap Test', 'T-TL-Z', 'staff');
update members set pin_hash = crypt('1111', gen_salt('bf', 4))
 where id = '7ab20000-0000-0000-0000-0000000000f1';
insert into auditlog.staff_sessions (staff_id, device, till_id, token_hash, trust) values
  ('7ab20000-0000-0000-0000-0000000000f1', '7ab20000-0000-0000-0000-0000000000d1', 'till-8',
   sha256(convert_to('tl-zed', 'utf8')), 'pin');

select pg_temp.caller('till', 'PATCH', '/members', 'tl-zed');
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set id = '7ab20000-0000-0000-0000-0000000000f2'
        where id = '7ab20000-0000-0000-0000-0000000000f1'$sql$)
  = 'A member''s id cannot be changed from the till',
  'a till cannot move a member to another id');
select pg_temp.caller('database');
delete from members where id = '7ab20000-0000-0000-0000-0000000000f1';
select pg_temp.caller('till', 'PATCH', '/members', 'tl-zed');
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set id = '7ab20000-0000-0000-0000-0000000000f1'
        where id = '7ab20000-0000-0000-0000-0000000000e1'$sql$)
  = 'A member''s id cannot be changed from the till',
  'a till cannot move Nikki''s row onto the id its own session was opened for');
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set id = '7ab20000-0000-0000-0000-0000000000f1', name = 'Nikki (moved)'
        where id = '7ab20000-0000-0000-0000-0000000000e1'$sql$)
  = 'A member''s id cannot be changed from the till',
  'nor as part of an ordinary-looking edit');
select pg_temp.caller('till', 'POST', '/rpc/set_tab_limit', 'tl-zed');
select pg_temp.ok(pg_temp.refusal($sql$select set_tab_limit('7ab20000-0000-0000-0000-000000000001', 888)$sql$)
                  = 'Only Admin or Nikki can set a tab limit',
  'so a session opened for someone else cannot set a tab limit');
select pg_temp.caller('till', 'POST', '/rpc/unblock_tab', 'tl-zed');
select pg_temp.ok(pg_temp.refusal($sql$select unblock_tab('7ab20000-0000-0000-0000-000000000003')$sql$)
                  = 'Only Admin or Nikki can unblock a tab',
  'or unblock a tab');
-- A member-app user: row security already hides every row but their own,
-- so this matches nothing rather than being refused. Either way no row
-- moves (asserted just below).
select pg_temp.caller('member', 'PATCH', '/members');
select pg_temp.refusal(
  $sql$update members set id = '7ab20000-0000-0000-0000-0000000000f1'
        where id = '7ab20000-0000-0000-0000-0000000000e1'$sql$);
select pg_temp.caller('database');
select pg_temp.ok((select count(*) = 1 from members where id = '7ab20000-0000-0000-0000-0000000000e1')
              and not exists (select 1 from members where id = '7ab20000-0000-0000-0000-0000000000f1')
              and (select tab_limit = 10.00 from members where id = '7ab20000-0000-0000-0000-000000000001'),
  'none of the refused attempts moved a row or changed the limit');
-- A row re-sent with its own id is not a change.
select pg_temp.caller('till', 'PATCH', '/members', 'tl-nikki');
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set id = '7ab20000-0000-0000-0000-000000000002', notes = 'id re-sent unchanged'
        where id = '7ab20000-0000-0000-0000-000000000002'$sql$) is null,
  're-sending a member''s own id unchanged is not refused');

-- A member form that re-sends the row with both values unchanged is fine,
-- and so is an edit that never mentions them.
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set tab_limit = 10, can_unblock_tabs = false, notes = 'edited with unchanged values re-sent'
        where id = '7ab20000-0000-0000-0000-000000000001'$sql$) is null,
  're-sending tab_limit and can_unblock_tabs unchanged is not refused');
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set name = 'Has A Limit (edited)', phone = '07700 900555'
        where id = '7ab20000-0000-0000-0000-000000000001'$sql$) is null,
  'an ordinary member edit is not refused');

-- New members.
select pg_temp.caller('till', 'POST', '/members', 'tl-nikki');
select pg_temp.ok(pg_temp.refusal(
  $sql$insert into members (name, membership_number, tab_limit) values ('Born With A Limit', 'T-TL-X1', 5)$sql$)
  = 'Only Admin or Nikki can set a tab limit',
  'a till cannot create a member with a tab limit already set');
select pg_temp.ok(pg_temp.refusal(
  $sql$insert into members (name, membership_number, membership_tier, can_unblock_tabs)
       values ('Born An Admin', 'T-TL-X2', 'staff', true)$sql$)
  = 'Who can unblock tabs and set tab limits cannot be changed from the till',
  'a till cannot create a staff member who can unblock tabs');
select pg_temp.ok(pg_temp.refusal(
  $sql$insert into members (name, membership_number, phone) values ('Ordinary New Member', 'T-TL-X3', '07700 900556')$sql$)
  is null,
  'an ordinary new member is not refused');

-- The owner, working in the database, is not an API caller and is not restricted.
select pg_temp.caller('database');
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set can_unblock_tabs = true where id = '7ab20000-0000-0000-0000-0000000000e2'$sql$) is null
  and pg_temp.refusal(
  $sql$update members set can_unblock_tabs = false where id = '7ab20000-0000-0000-0000-0000000000e2'$sql$) is null
  and pg_temp.refusal(
  $sql$update members set tab_limit = 10 where id = '7ab20000-0000-0000-0000-000000000001'$sql$) is null,
  'the SQL editor can still change the permission and a limit');
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set id = '7ab20000-0000-0000-0000-0000000000f3' where id = '7ab20000-0000-0000-0000-0000000000e3'$sql$) is null
  and pg_temp.refusal(
  $sql$update members set id = '7ab20000-0000-0000-0000-0000000000e3' where id = '7ab20000-0000-0000-0000-0000000000f3'$sql$) is null,
  'and can still move a member to another id');

-- A limit below zero cannot be stored by any route.
select pg_temp.ok(pg_temp.refusal(
  $sql$update members set tab_limit = -5 where id = '7ab20000-0000-0000-0000-000000000001'$sql$) is not null,
  'the table itself refuses a negative limit');

-- ── D. Trigger order ─────────────────────────────────────────────────────

-- The limit guard must not sort after PR A's self-lifting trigger, which
-- has to fire last (tab_auto_block.test.sql explains why).
select pg_temp.ok(
  (select array_agg(tgname::text order by tgname) from pg_trigger
    where tgrelid = 'public.members'::regclass and not tgisinternal
      and tgname in ('aa_audit_guard_fields', 'members_guard_tab_limit', 'members_guard_tab_unblock', 'members_tab_auto_unblock'))
  = array['aa_audit_guard_fields', 'members_guard_tab_limit', 'members_guard_tab_unblock', 'members_tab_auto_unblock'],
  'the limit guard fires before the self-lifting trigger');
-- tgtype bits: 1 row, 2 before, 4 insert, 16 update.
select pg_temp.ok(
  (select (tgtype & 1) = 1 and (tgtype & 2) = 2 and (tgtype & 4) = 4 and (tgtype & 16) = 16
     from pg_trigger where tgrelid = 'public.members'::regclass and tgname = 'members_guard_tab_limit'),
  'the limit guard covers new members as well as edits');
select pg_temp.ok(
  (select array_agg(a.attname::text order by a.attname)
     from pg_trigger t join pg_attribute a on a.attrelid = t.tgrelid and a.attnum = any (t.tgattr)
    where t.tgrelid = 'public.members'::regclass and t.tgname = 'members_guard_tab_limit')
  = array['can_unblock_tabs', 'id', 'tab_limit'],
  'and looks at id as well as tab_limit and can_unblock_tabs');

-- ── E. Limits are a till rule: the database never refuses a sale ─────────

-- 'Has A Limit' owes 8.00 against a limit of 10.00. A 5.00 round takes it
-- to 13.00. create_order_with_items also replays sales queued offline,
-- where the drink has already been served, so it must still succeed.
select pg_temp.caller('till', 'POST', '/rpc/create_order_with_items', 'tl-kim');
select create_order_with_items(
  jsonb_build_object('id', '7ab20000-0000-0000-0000-0000000000a1',
                     'member_id', '7ab20000-0000-0000-0000-000000000001',
                     'staff_id', '7ab20000-0000-0000-0000-0000000000e2',
                     'payment_method', 'tab', 'total_amount', 5.00, 'till_id', 'till-8'),
  '[]'::jsonb);
select pg_temp.caller('database');
select pg_temp.ok((select tab_balance = 13.00 and tab_limit = 10.00
                     from members where id = '7ab20000-0000-0000-0000-000000000001'),
  'create_order_with_items over the limit still succeeds');
select pg_temp.ok(exists (select 1 from orders
                           where id = '7ab20000-0000-0000-0000-0000000000a1' and status = 'paid'),
  'and the sale is stored');

-- A correction past the limit stays possible.
select pg_temp.caller('till', 'POST', '/rpc/adjust_tab_balance', 'tl-kim');
select adjust_tab_balance('7ab20000-0000-0000-0000-000000000001', 2.00);
select pg_temp.caller('database');
select pg_temp.ok((select tab_balance = 15.00 from members where id = '7ab20000-0000-0000-0000-000000000001'),
  'an adjustment past the limit still succeeds');

-- Paying is never limited, and leaves the limit in place.
select pg_temp.caller('till', 'POST', '/rpc/settle_tab', 'tl-kim');
select settle_tab('7ab20000-0000-0000-0000-000000000001', 15.00, 'cash', 'till-8', '7ab20000-0000-0000-0000-0000000000e2');
select pg_temp.caller('database');
select pg_temp.ok((select tab_balance = 0 and tab_limit = 10.00
                     from members where id = '7ab20000-0000-0000-0000-000000000001'),
  'paying a tab off leaves its limit in place');

-- ── F. unblock_tab needs a PIN-verified session too ──────────────────────

select pg_temp.caller('till', 'POST', '/rpc/unblock_tab', 'tl-kim');
select pg_temp.ok(pg_temp.refusal($sql$select unblock_tab('7ab20000-0000-0000-0000-000000000003')$sql$)
                  = 'Only Admin or Nikki can unblock a tab',
  'staff without the permission still cannot unblock');

select pg_temp.caller('till', 'POST', '/rpc/unblock_tab', 'tl-nikki-claimed');
select pg_temp.ok(pg_temp.refusal($sql$select unblock_tab('7ab20000-0000-0000-0000-000000000003')$sql$)
                  = 'Only Admin or Nikki can unblock a tab',
  'a claimed session cannot unblock a tab, even as Nikki');

select pg_temp.caller('till', 'POST', '/rpc/unblock_tab');
select pg_temp.ok(pg_temp.refusal($sql$select unblock_tab('7ab20000-0000-0000-0000-000000000003')$sql$)
                  = 'Only Admin or Nikki can unblock a tab',
  'a till with nobody signed in cannot unblock a tab');

select pg_temp.caller('member', 'POST', '/rpc/unblock_tab');
select pg_temp.ok(pg_temp.refusal($sql$select unblock_tab('7ab20000-0000-0000-0000-000000000003')$sql$)
                  = 'permission denied',
  'a member-app user cannot unblock a tab');

select pg_temp.caller('database');
select pg_temp.ok((select tab_blocked from members where id = '7ab20000-0000-0000-0000-000000000003'),
  'none of the refused attempts unblocked the tab');

select pg_temp.caller('till', 'POST', '/rpc/unblock_tab', 'tl-nikki');
select unblock_tab('7ab20000-0000-0000-0000-000000000003');
select pg_temp.caller('database');
select pg_temp.ok((select not tab_blocked and tab_blocked_at is null and tab_blocked_by is null
                     from members where id = '7ab20000-0000-0000-0000-000000000003'),
  'Nikki, signed in with her PIN, can unblock a tab');

-- The owner in the SQL editor is unaffected.
select unblock_tab('7ab20000-0000-0000-0000-000000000004');
select pg_temp.ok((select not tab_blocked from members where id = '7ab20000-0000-0000-0000-000000000004'),
  'unblock_tab still works from the database itself');

-- Restated, so its hardening and grants must have been restated with it.
select pg_temp.ok((select prosecdef and proconfig::text like '%search_path=%'
                     from pg_proc where oid = 'public.unblock_tab(uuid)'::regprocedure)
              and has_function_privilege('authenticated', 'unblock_tab(uuid)', 'execute')
              and not has_function_privilege('anon', 'unblock_tab(uuid)', 'execute')
              and (select count(*) = 1 from pg_proc where proname = 'unblock_tab' and pronamespace = 'public'::regnamespace),
  'unblock_tab is still security definer with a fixed search_path, for tills and not for anonymous callers, and there is one of it');

-- ── G. The audit layer is undisturbed ────────────────────────────────────

select pg_temp.ok((select count(*) from auditlog.failures) = :failures_before,
  'no audit capture or guard failures were recorded');
select pg_temp.ok(auditlog.manifest() = (select digest from auditlog.manifests order by id desc limit 1),
  'the audit layer''s own code is unchanged, so no manifest re-acceptance is needed');

rollback;
