-- Tests for 20261211120000_loyalty.sql: stamps, status levels and rewards
-- worked out from orders, and using a reward.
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
    when 'till' then '10a10000-0000-0000-0000-0000000000d1'
    when 'member' then '10a10000-0000-0000-0000-0000000000d2' end;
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
  ('10a10000-0000-0000-0000-0000000000d1'),
  ('10a10000-0000-0000-0000-0000000000d2');
insert into till_devices (auth_user_id, till_id, name)
values ('10a10000-0000-0000-0000-0000000000d1', 'till-7', 'Loyalty test till');

insert into products (id, name, category, standard_price, member_price, unit) values
  ('10a10000-0000-0000-0000-0000000000a1', 'Loyalty Test Pint', 'draught', 5.40, 4.40, 'pint'),
  ('10a10000-0000-0000-0000-0000000000a2', 'Loyalty Test Bottle Of Wine', 'other', 18.00, 16.00, 'each');

insert into members (id, name, membership_number, membership_tier, auth_user_id) values
  ('10a10000-0000-0000-0000-000000000001', 'New Member', 'T-LY-01', 'member', null),
  ('10a10000-0000-0000-0000-000000000002', 'Nine Visits', 'T-LY-02', 'member', '10a10000-0000-0000-0000-0000000000d2'),
  ('10a10000-0000-0000-0000-000000000003', 'Ninth Is Today', 'T-LY-03', 'member', null),
  ('10a10000-0000-0000-0000-000000000004', 'Let It Lapse', 'T-LY-04', 'member', null),
  ('10a10000-0000-0000-0000-000000000005', 'A Regular', 'T-LY-05', 'member', null),
  ('10a10000-0000-0000-0000-000000000006', 'A Legend', 'T-LY-06', 'member', null),
  ('10a10000-0000-0000-0000-000000000007', 'Works Here', 'T-LY-07', 'staff', null),
  ('10a10000-0000-0000-0000-000000000008', 'Came Before Launch', 'T-LY-08', 'member', null),
  ('10a10000-0000-0000-0000-000000000009', 'On Grace', 'T-LY-09', 'member', null),
  ('10a10000-0000-0000-0000-00000000000a', 'A Local', 'T-LY-10', 'member', null),
  ('10a10000-0000-0000-0000-00000000000b', 'Long Gone', 'T-LY-11', 'member', null);

-- The scheme as shipped, started long enough ago for these tests.
update loyalty_settings
   set stamps_per_card = 10, head_start = 1, min_spend = 5.00, reward_max_value = 5.00, reward_expiry_days = 60,
       upper_reward_max_value = 7.00, regular_visits = 20, local_visits = 40, legend_visits = 60,
       status_window_days = 90, status_grace_days = 30, include_staff = false, tier_tab_limits = false,
       member_tab_limit = 50, regular_tab_limit = 100, local_tab_limit = 150, legend_tab_limit = 200,
       start_date = current_date - 300;

create function pg_temp.trading_today() returns date language sql as $$
  select ((now() at time zone 'UTC') - interval '6 hours')::date
$$;

-- One sale of a pint, p_days_ago trading days back, for p_total (enough
-- for a stamp by default). Returns the order id.
create function pg_temp.visit(p_member uuid, p_days_ago integer, p_total numeric default 8.80) returns uuid language sql as $$
  select create_order_with_items(
    jsonb_build_object('member_id', p_member, 'payment_method', 'cash', 'total_amount', p_total,
                       'till_id', 'till-7', 'created_at', now() - make_interval(days => p_days_ago)),
    jsonb_build_array(jsonb_build_object('product_id', '10a10000-0000-0000-0000-0000000000a1',
                                         'quantity', 1, 'unit_price', 4.40, 'member_price_applied', true)))
$$;
create function pg_temp.standing(p_member uuid) returns jsonb language sql as
$$ select member_loyalty(p_member) $$;

-- ── A. Who may call what ─────────────────────────────────────────────────

select pg_temp.ok(has_function_privilege('authenticated', 'member_loyalty(uuid)', 'execute')
              and not has_function_privilege('anon', 'member_loyalty(uuid)', 'execute')
              and has_function_privilege('authenticated', 'redeem_loyalty_reward(uuid, uuid, uuid, uuid, numeric, uuid, text)', 'execute')
              and not has_function_privilege('anon', 'redeem_loyalty_reward(uuid, uuid, uuid, uuid, numeric, uuid, text)', 'execute'),
  'signed-in callers may call the loyalty functions; anonymous ones may not');
select pg_temp.ok((select bool_and(prosecdef and proconfig::text like '%search_path=%')
                     from pg_proc where proname in ('member_loyalty', 'redeem_loyalty_reward')),
  'both functions are security definer with a fixed search_path');
select pg_temp.ok(not has_table_privilege('authenticated', 'loyalty_redemptions', 'insert')
              and not has_table_privilege('authenticated', 'loyalty_settings', 'update'),
  'a till cannot write a redemption or the settings directly');

-- ── B. A card fills one visit a day ──────────────────────────────────────

select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000001')
    @> '{"eligible": true, "stamps": 1, "stamps_per_card": 10, "to_go": 9, "visits_total": 0, "visited_today": false, "rewards_available": 0, "rewards_pending": 0, "status": "member"}',
  'a member who has not been in has the head-start stamp and nine visits to go');

select pg_temp.visit('10a10000-0000-0000-0000-000000000001', 3);
select pg_temp.visit('10a10000-0000-0000-0000-000000000001', 3);
select pg_temp.visit('10a10000-0000-0000-0000-000000000001', 3);
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000001') @> '{"stamps": 2, "to_go": 8, "visits_total": 1}',
  'three rounds on one day are one stamp');

select pg_temp.visit('10a10000-0000-0000-0000-000000000001', 2) as voided_order \gset
update orders set status = 'voided' where id = :'voided_order';
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000001') @> '{"stamps": 2, "visits_total": 1}',
  'a voided sale earns no stamp');

insert into orders (member_id, till_id, payment_method, total_amount, status, is_tab_settlement, created_at)
values ('10a10000-0000-0000-0000-000000000001', 'till-7', 'cash', 20, 'paid', true, now() - interval '1 day');
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000001') @> '{"stamps": 2, "visits_total": 1}',
  'paying off a tab is not a visit');

select pg_temp.visit('10a10000-0000-0000-0000-000000000001', 5, 5.00);
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000001') @> '{"stamps": 2, "visits_total": 1}',
  'a day''s spend of exactly £5 is not over £5: no stamp');

select pg_temp.visit('10a10000-0000-0000-0000-000000000001', 0, 4.40);
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000001')
    @> '{"stamps": 2, "visits_total": 1, "visited_today": false, "spent_today": 4.40, "min_spend": 5.00}',
  'one pint under £5 today has not earned the stamp yet');
select pg_temp.visit('10a10000-0000-0000-0000-000000000001', 0, 4.40);
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000001')
    @> '{"stamps": 3, "visits_total": 2, "visited_today": true, "spent_today": 8.80}',
  'a second round takes the day over £5: today''s stamp');
select pg_temp.ok(jsonb_array_length(pg_temp.standing('10a10000-0000-0000-0000-000000000001') -> 'stamp_dates') = 2,
  'the card lists the day of each stamp');

-- ── C. A full card earns a reward, usable from the next day ──────────────

select pg_temp.visit('10a10000-0000-0000-0000-000000000002', d) from generate_series(1, 9) d;
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000002')
    @> '{"stamps": 1, "to_go": 9, "visits_total": 9, "rewards_available": 1, "rewards_pending": 0}',
  'nine visits fill the card: one reward ready and a fresh card');
select pg_temp.ok((pg_temp.standing('10a10000-0000-0000-0000-000000000002') ->> 'next_expiry')::date
                  = ((now() at time zone 'UTC') - interval '6 hours')::date - 1 + 60,
  'the reward lasts 60 days from the visit that earned it');

select pg_temp.visit('10a10000-0000-0000-0000-000000000003', d) from generate_series(0, 8) d;
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000003') @> '{"rewards_available": 0, "rewards_pending": 1}',
  'a reward earned today waits until tomorrow');

select pg_temp.visit('10a10000-0000-0000-0000-000000000004', d) from generate_series(70, 78) d;
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000004') @> '{"rewards_available": 0, "rewards_pending": 0, "visits_total": 9}',
  'a reward not used within 60 days has gone');

-- ── D. Using a reward (as a till) ────────────────────────────────────────

select pg_temp.caller('till', 'POST', '/rpc/redeem_loyalty_reward');

select pg_temp.ok(pg_temp.refusal($sql$select redeem_loyalty_reward('10a10000-0000-0000-0000-0000000000f1',
    '10a10000-0000-0000-0000-000000000003', null, '10a10000-0000-0000-0000-0000000000a1', 4.40)$sql$)
  = 'This member has no reward to use',
  'a reward earned today cannot be used today');
select pg_temp.ok(pg_temp.refusal($sql$select redeem_loyalty_reward('10a10000-0000-0000-0000-0000000000f1',
    '10a10000-0000-0000-0000-000000000004', null, '10a10000-0000-0000-0000-0000000000a1', 4.40)$sql$)
  = 'This member has no reward to use',
  'a lapsed reward cannot be used');
select pg_temp.ok(pg_temp.refusal($sql$select redeem_loyalty_reward('10a10000-0000-0000-0000-0000000000f1',
    '10a10000-0000-0000-0000-000000000002', null, '10a10000-0000-0000-0000-0000000000a2', 16.00)$sql$)
  like 'A reward covers one item up to £5%',
  'a reward cannot be spent on something over the limit');

select pg_temp.ok(redeem_loyalty_reward('10a10000-0000-0000-0000-0000000000f2',
    '10a10000-0000-0000-0000-000000000002', '10a10000-0000-0000-0000-0000000000c1',
    '10a10000-0000-0000-0000-0000000000a1', 4.40, null, 'till-7') @> '{"rewards_available": 0}',
  'a till can use the reward, and it is then gone');
select pg_temp.ok(redeem_loyalty_reward('10a10000-0000-0000-0000-0000000000f2',
    '10a10000-0000-0000-0000-000000000002', '10a10000-0000-0000-0000-0000000000c1',
    '10a10000-0000-0000-0000-0000000000a1', 4.40, null, 'till-7') @> '{"rewards_available": 0}',
  'sending the same redemption again is not an error');
select pg_temp.ok(pg_temp.refusal($sql$select redeem_loyalty_reward('10a10000-0000-0000-0000-0000000000f3',
    '10a10000-0000-0000-0000-000000000002', null, '10a10000-0000-0000-0000-0000000000a1', 4.40)$sql$)
  = 'This member has no reward to use',
  'one reward cannot be used twice');
select pg_temp.ok(pg_temp.refusal($sql$insert into loyalty_redemptions (id, member_id, value)
    values ('10a10000-0000-0000-0000-0000000000f4', '10a10000-0000-0000-0000-000000000002', 1)$sql$) is not null,
  'a till cannot write a redemption except through the function');

select pg_temp.caller('database');
select pg_temp.ok((select count(*) = 1 and bool_and(product_name = 'Loyalty Test Pint' and value = 4.40 and till_id = 'till-7')
                     from loyalty_redemptions where member_id = '10a10000-0000-0000-0000-000000000002'),
  'exactly one redemption is stored, with what it was spent on');
select pg_temp.ok(exists (select 1 from auditlog.log l
                           where l.table_name = 'loyalty_redemptions' and l.action = 'insert'
                             and l.row_pk = '10a10000-0000-0000-0000-0000000000f2' and l.actor = 'till'),
  'the audit log records the reward being used, by a till');

-- ── E. Status ────────────────────────────────────────────────────────────

select pg_temp.visit('10a10000-0000-0000-0000-000000000005', d) from generate_series(1, 20) d;
select pg_temp.visit('10a10000-0000-0000-0000-000000000005', d) from generate_series(120, 130) d;
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000005')
    @> '{"status": "regular", "visits_in_window": 20, "next_status": "local", "next_status_visits": 40, "status_at_risk": false, "keep_visits_needed": null, "reward_max_value": 5.00, "tab_limit": null}',
  'twenty visits in the last 90 days make a Regular; older visits do not count towards status');

select pg_temp.visit('10a10000-0000-0000-0000-00000000000a', d) from generate_series(1, 40) d;
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-00000000000a')
    @> '{"status": "local", "next_status": "legend", "next_status_visits": 60, "reward_max_value": 7.00}',
  'forty make a Local, whose reward covers a dearer drink');

select pg_temp.visit('10a10000-0000-0000-0000-000000000006', d) from generate_series(1, 60) d;
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000006')
    @> '{"status": "legend", "next_status": null, "next_status_visits": null}',
  'sixty make a Legend, the top level');

-- Grace. Nineteen visits count today, but yesterday the count was twenty
-- (the visit 90 days back had not aged out yet): still a Regular for 30
-- days from then. Only the 14 recent visits will still count on the last
-- day of grace, so six more are needed to stay.
select pg_temp.visit('10a10000-0000-0000-0000-000000000009', d) from generate_series(1, 14) d;
select pg_temp.visit('10a10000-0000-0000-0000-000000000009', d) from generate_series(85, 94) d;
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000009')
    @> jsonb_build_object('status', 'regular', 'visits_in_window', 19, 'status_at_risk', true,
                          'keep_visits_needed', 6, 'keep_by', (pg_temp.trading_today() + 28)::text),
  'a level is kept for 30 days after the count last earned it, with the visits needed to keep it');

select pg_temp.visit('10a10000-0000-0000-0000-00000000000b', d) from generate_series(125, 150) d;
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-00000000000b')
    @> '{"status": "member", "status_at_risk": false, "next_status": "regular"}',
  'once grace has run out the level is gone');

-- Tab limits by level: off until switched on.
update loyalty_settings set tier_tab_limits = true;
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000001') @> '{"tab_limit": 50.00}'
              and pg_temp.standing('10a10000-0000-0000-0000-000000000005') @> '{"tab_limit": 100.00}'
              and pg_temp.standing('10a10000-0000-0000-0000-00000000000a') @> '{"tab_limit": 150.00}'
              and pg_temp.standing('10a10000-0000-0000-0000-000000000006') @> '{"tab_limit": 200.00}'
              and pg_temp.standing('10a10000-0000-0000-0000-000000000009') @> '{"tab_limit": 100.00}',
  'switched on, each level has its tab limit, and a level held on grace keeps its limit');
update loyalty_settings set tier_tab_limits = false;

-- ── F. Who is in the scheme ──────────────────────────────────────────────

select pg_temp.visit('10a10000-0000-0000-0000-000000000007', d) from generate_series(1, 9) d;
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000007') = '{"eligible": false}',
  'staff are left out');
update loyalty_settings set include_staff = true;
select pg_temp.ok(pg_temp.standing('10a10000-0000-0000-0000-000000000007') @> '{"eligible": true, "rewards_available": 1}',
  'unless the setting says to include them');
update loyalty_settings set include_staff = false;

select pg_temp.visit('10a10000-0000-0000-0000-000000000008', d) from generate_series(1, 9) d;
update loyalty_settings set start_date = current_date - 5;
select pg_temp.ok((pg_temp.standing('10a10000-0000-0000-0000-000000000008') ->> 'visits_total')::int between 4 and 6
              and pg_temp.standing('10a10000-0000-0000-0000-000000000008') @> '{"rewards_available": 0}',
  'visits from before the scheme started do not count');
update loyalty_settings set start_date = current_date - 300;

-- ── G. The member app ────────────────────────────────────────────────────

select pg_temp.caller('member', 'POST', '/rpc/member_loyalty');
select pg_temp.ok(member_loyalty('10a10000-0000-0000-0000-000000000002') @> '{"eligible": true, "visits_total": 9}',
  'a member can see their own card');
select pg_temp.ok(pg_temp.refusal($sql$select member_loyalty('10a10000-0000-0000-0000-000000000005')$sql$) = 'permission denied',
  'but not somebody else''s');
select pg_temp.ok(pg_temp.refusal($sql$select redeem_loyalty_reward('10a10000-0000-0000-0000-0000000000f5',
    '10a10000-0000-0000-0000-000000000002', null, '10a10000-0000-0000-0000-0000000000a1', 1)$sql$)
  = 'permission denied: till devices only',
  'and cannot hand themselves a reward');
select pg_temp.ok((select count(*) = 1 from loyalty_redemptions),
  'a member reads their own redemptions and nobody else''s');

select pg_temp.caller('database');
rollback;
