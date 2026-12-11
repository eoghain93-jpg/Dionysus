-- Loyalty: a stamp card, status levels and rewards for members.
--
-- Asked for by Eoghain (11 Dec 2026). The rules, in one place:
--
--   * A VISIT is a trading day (06:00 UTC to 06:00 UTC, as everywhere else)
--     on which the member's sales add up to MORE THAN min_spend (£5). Voided
--     sales and tab settlements do not count. One visit a day however much
--     more is bought, so the scheme rewards coming in, never drinking more
--     (Licensing Act 2003 mandatory condition on irresponsible promotions).
--   * A card holds stamps_per_card stamps and starts with head_start of
--     them already on it, so (stamps_per_card - head_start) visits fill a
--     card. A full card earns one REWARD: one drink on the house, worth up
--     to reward_max_value at the price the member would have paid.
--   * A reward can be used from the trading day AFTER the visit that
--     earned it, and for reward_expiry_days after that visit.
--   * STATUS (the LEVEL) is how many visits fall in the last
--     status_window_days: 'regular' from regular_visits, 'local' from
--     local_visits, 'legend' from legend_visits, else 'member'.
--   * GRACE: a level, once reached, is kept for status_grace_days after the
--     last day the count was high enough. So the level is the best one the
--     count earned on any of the last status_grace_days days. While a
--     member is living on grace the answer says how many more visits keep
--     the level, and by when (keep_visits_needed, keep_by).
--   * PERKS: a Local or Legend's reward covers a drink up to
--     upper_reward_max_value instead of reward_max_value.
--   * TAB LIMITS BY LEVEL (tier_tab_limits, OFF until Eoghain says go):
--     when on, a member with no limit of their own (members.tab_limit, set
--     by Admin or Nikki, which always wins) gets their level's limit. As
--     with members.tab_limit the till enforces it before a tab sale;
--     nothing here refuses a sale.
--   * Staff (membership_tier = 'staff') are left out unless include_staff.
--   * Visits count from start_date: the day this migration is applied.
--
-- NOTHING IS STORED PER STAMP. Stamps, status and rewards earned are
-- worked out from orders every time they are asked for, so:
--   * a sale queued on an offline till earns its stamp when it syncs, with
--     the date it was rung;
--   * a voided sale takes its stamp away again;
--   * create_order_with_items is not touched.
-- The one thing stored is a reward being USED (loyalty_redemptions).
--
--   1. loyalty_settings     the numbers above, one row
--   2. loyalty_redemptions  one row per reward used
--   3. member_loyalty(member)        where a member stands, as jsonb
--   4. redeem_loyalty_reward(...)    use a reward; till only, checked here
--
-- Nothing here touches the audit layer's own functions or triggers, so
-- auditlog.accept_manifest() is not called. The two new tables are given
-- the capture triggers the documented way, with auditlog.attach_all(), and
-- their keys are called id (see 20261207120000 for why).

set local lock_timeout = '10s';

-- ── 1. Settings ──────────────────────────────────────────────────────────

create table if not exists public.loyalty_settings (
  id text primary key default 'main' check (id = 'main'),
  stamps_per_card integer not null default 10 check (stamps_per_card between 2 and 50),
  head_start integer not null default 1 check (head_start >= 0),
  min_spend numeric(10,2) not null default 5.00 check (min_spend >= 0),
  reward_max_value numeric(10,2) not null default 5.00 check (reward_max_value >= 0),
  reward_expiry_days integer not null default 60 check (reward_expiry_days >= 1),
  upper_reward_max_value numeric(10,2) not null default 7.00 check (upper_reward_max_value >= 0),
  regular_visits integer not null default 20 check (regular_visits >= 1),
  local_visits integer not null default 40 check (local_visits >= 1),
  legend_visits integer not null default 60 check (legend_visits >= 1),
  status_window_days integer not null default 90 check (status_window_days >= 1),
  status_grace_days integer not null default 30 check (status_grace_days between 1 and 365),
  tier_tab_limits boolean not null default false,
  member_tab_limit numeric(10,2) not null default 50.00 check (member_tab_limit >= 0),
  regular_tab_limit numeric(10,2) not null default 100.00 check (regular_tab_limit >= 0),
  local_tab_limit numeric(10,2) not null default 150.00 check (local_tab_limit >= 0),
  legend_tab_limit numeric(10,2) not null default 200.00 check (legend_tab_limit >= 0),
  include_staff boolean not null default false,
  start_date date not null default (((now() at time zone 'UTC') - interval '6 hours')::date),
  constraint loyalty_head_start_below_card check (head_start < stamps_per_card),
  constraint loyalty_levels_in_order check (regular_visits < local_visits and local_visits < legend_visits)
);
comment on table public.loyalty_settings is
  'The one row of numbers the loyalty scheme runs on. Changed from the SQL editor for now; tills and members can read it.';

insert into public.loyalty_settings (id) values ('main') on conflict (id) do nothing;

alter table public.loyalty_settings enable row level security;
revoke all on table public.loyalty_settings from public, anon, authenticated;
grant select on table public.loyalty_settings to authenticated;
drop policy if exists "Signed-in read" on public.loyalty_settings;
create policy "Signed-in read" on public.loyalty_settings
  for select to authenticated using (true);

-- ── 2. Rewards used ──────────────────────────────────────────────────────

-- order_id has no foreign key on purpose: the reward is recorded just
-- BEFORE its sale is saved, and that sale may sit in a till's offline queue
-- for a while if the connection drops in between.
create table if not exists public.loyalty_redemptions (
  id uuid primary key,
  member_id uuid not null references public.members(id),
  order_id uuid,
  product_id uuid references public.products(id),
  product_name text,
  value numeric(10,2) not null check (value >= 0),
  staff_id uuid,
  till_id text not null default 'till-1',
  created_at timestamptz not null default now()
);
comment on table public.loyalty_redemptions is
  'One row each time a member uses a loyalty reward: what it was spent on and what that would have cost them. Written only by redeem_loyalty_reward.';

create index if not exists loyalty_redemptions_member_idx on public.loyalty_redemptions (member_id, created_at);
create index if not exists loyalty_redemptions_created_at_idx on public.loyalty_redemptions (created_at);

alter table public.loyalty_redemptions enable row level security;
revoke all on table public.loyalty_redemptions from public, anon, authenticated;
grant select on table public.loyalty_redemptions to authenticated;

drop policy if exists "Till device read" on public.loyalty_redemptions;
create policy "Till device read" on public.loyalty_redemptions
  for select to authenticated using (public.is_till_device(auth.uid()));

drop policy if exists "Members read own" on public.loyalty_redemptions;
create policy "Members read own" on public.loyalty_redemptions
  for select to authenticated
  using (exists (select 1 from public.members m
                  where m.id = loyalty_redemptions.member_id and m.auth_user_id = auth.uid()));

select auditlog.attach_all();

-- ── 3. Where a member stands ─────────────────────────────────────────────

-- Who may ask: a till, the member themselves (member app), or the database
-- / an edge function (no auth.uid()). Anyone else is refused.
--
-- Returns jsonb:
--   eligible            false for staff when include_staff is off
--   stamps              stamps on the current card (head start included)
--   stamps_per_card
--   to_go               visits still needed to fill the card
--   visits_total        visits since start_date
--   visited_today       this trading day already has its stamp
--   spent_today         what the member's sales today add up to so far
--   min_spend           a day earns its stamp once spent_today is MORE than this
--   rewards_available   rewards that can be used right now
--   rewards_pending     earned today, usable from tomorrow
--   next_expiry         last day the oldest usable reward can be used
--   reward_max_value    what one reward covers, at this member's level
--   status              'member' | 'regular' | 'local' | 'legend'
--   visits_in_window    visits in the last status_window_days
--   next_status         the level above, or null at the top
--   next_status_visits  visits_in_window needed for it
--   status_at_risk      true while the level is held on grace alone
--   keep_visits_needed  more visits that keep the level (null if not at risk)
--   keep_by             last day to make them (null if not at risk)
--   tab_limit           the level's tab limit; null while tier_tab_limits is off
--   stamp_dates         the trading days stamped on the current card
create or replace function public.member_loyalty(p_member_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  s public.loyalty_settings;
  v_tier text;
  v_today date := ((now() at time zone 'UTC') - interval '6 hours')::date;
  v_per integer;
  v_days date[];
  v_visits integer;
  v_on_card integer;
  v_in_window integer;
  v_red date[];
  v_ptr integer := 1;
  v_k integer;
  v_earned date;
  v_expires date;
  v_available integer := 0;
  v_pending integer := 0;
  v_next_expiry date;
  v_status text;
  v_rank integer := 0;
  v_rank_g integer;
  v_count_g integer;
  v_last_ok date;
  v_need integer;
  v_keep_by date;
  v_keep_needed integer;
  v_reward_max numeric;
  v_used boolean;
  v_spent_today numeric;
begin
  if auth.uid() is not null
     and not is_till_device(auth.uid())
     and not exists (select 1 from members where id = p_member_id and auth_user_id = auth.uid()) then
    raise exception 'permission denied' using errcode = 'insufficient_privilege';
  end if;

  select * into s from loyalty_settings where id = 'main';
  if not found then
    return jsonb_build_object('eligible', false);
  end if;

  select membership_tier into v_tier from members where id = p_member_id;
  if not found then
    raise exception 'Member not found';
  end if;
  if v_tier = 'staff' and not s.include_staff then
    return jsonb_build_object('eligible', false);
  end if;

  v_per := s.stamps_per_card - s.head_start;

  -- The member's visits, oldest first.
  select coalesce(array_agg(d order by d), '{}') into v_days
    from (select ((o.created_at at time zone 'UTC') - interval '6 hours')::date as d,
                 sum(o.total_amount) as spent
            from orders o
           where o.member_id = p_member_id
             and o.status <> 'voided'
             and not coalesce(o.is_tab_settlement, false)
             and exists (select 1 from order_items i where i.order_id = o.id)
           group by 1) v
   where d >= s.start_date and d <= v_today and spent > s.min_spend;

  select coalesce(sum(o.total_amount), 0) into v_spent_today
    from orders o
   where o.member_id = p_member_id
     and o.status <> 'voided'
     and not coalesce(o.is_tab_settlement, false)
     and ((o.created_at at time zone 'UTC') - interval '6 hours')::date = v_today
     and exists (select 1 from order_items i where i.order_id = o.id);

  v_visits := coalesce(array_length(v_days, 1), 0);
  v_on_card := v_visits % v_per;

  select count(*) into v_in_window
    from unnest(v_days) d
   where d > v_today - s.status_window_days;

  -- Rewards used, oldest first, as trading days.
  select coalesce(array_agg(d order by d), '{}') into v_red
    from (select ((r.created_at at time zone 'UTC') - interval '6 hours')::date as d
            from loyalty_redemptions r
           where r.member_id = p_member_id) x;

  -- Walk the rewards earned, oldest first, pairing each with the first
  -- unused redemption that falls inside its window. A reward nobody used in
  -- time has expired; one earned today waits for tomorrow.
  v_k := 1;
  while v_k * v_per <= v_visits loop
    v_earned := v_days[v_k * v_per];
    v_expires := v_earned + s.reward_expiry_days;
    v_used := false;
    while v_ptr <= coalesce(array_length(v_red, 1), 0) and v_red[v_ptr] <= v_earned loop
      v_ptr := v_ptr + 1;  -- a redemption from before this reward existed
    end loop;
    if v_ptr <= coalesce(array_length(v_red, 1), 0) and v_red[v_ptr] <= v_expires then
      v_used := true;
      v_ptr := v_ptr + 1;
    end if;
    if not v_used then
      if v_earned >= v_today then
        v_pending := v_pending + 1;
      elsif v_today <= v_expires then
        v_available := v_available + 1;
        if v_next_expiry is null then v_next_expiry := v_expires; end if;
      end if;
    end if;
    v_k := v_k + 1;
  end loop;

  -- The level: the best one the 90-day count earned on any of the last
  -- status_grace_days days (today first), and the latest day it did.
  for g in 0 .. s.status_grace_days - 1 loop
    select count(*) into v_count_g
      from unnest(v_days) d
     where d > v_today - g - s.status_window_days and d <= v_today - g;
    v_rank_g := case when v_count_g >= s.legend_visits then 3
                     when v_count_g >= s.local_visits then 2
                     when v_count_g >= s.regular_visits then 1
                     else 0 end;
    if v_rank_g > v_rank then
      v_rank := v_rank_g;
      v_last_ok := v_today - g;
    end if;
  end loop;
  v_status := (array['member', 'regular', 'local', 'legend'])[v_rank + 1];

  -- Held on grace alone: today's count no longer earns it. Say how many
  -- more visits, by the last day of grace, would. Visits that will have
  -- aged out of the window by then do not help.
  if v_rank > 0 and v_last_ok < v_today then
    v_keep_by := v_last_ok + s.status_grace_days - 1;
    v_need := (array[s.regular_visits, s.local_visits, s.legend_visits])[v_rank];
    select greatest(v_need - count(*), 1)::integer into v_keep_needed
      from unnest(v_days) d
     where d > v_keep_by - s.status_window_days;
  end if;

  v_reward_max := case when v_rank >= 2 then greatest(s.upper_reward_max_value, s.reward_max_value)
                       else s.reward_max_value end;

  return jsonb_build_object(
    'eligible', true,
    'stamps', s.head_start + v_on_card,
    'stamps_per_card', s.stamps_per_card,
    'to_go', v_per - v_on_card,
    'visits_total', v_visits,
    'visited_today', v_visits > 0 and v_days[v_visits] = v_today,
    'spent_today', v_spent_today,
    'min_spend', s.min_spend,
    'rewards_available', v_available,
    'rewards_pending', v_pending,
    'next_expiry', v_next_expiry,
    'reward_max_value', v_reward_max,
    'status', v_status,
    'visits_in_window', v_in_window,
    'next_status', (array['regular', 'local', 'legend'])[v_rank + 1],
    'next_status_visits', (array[s.regular_visits, s.local_visits, s.legend_visits])[v_rank + 1],
    'status_at_risk', v_keep_by is not null,
    'keep_visits_needed', v_keep_needed,
    'keep_by', v_keep_by,
    'tab_limit', case when s.tier_tab_limits then
                   (array[s.member_tab_limit, s.regular_tab_limit, s.local_tab_limit, s.legend_tab_limit])[v_rank + 1]
                 end,
    'stamp_dates', coalesce((select jsonb_agg(d order by d)
                               from unnest(v_days[v_visits - v_on_card + 1 : v_visits]) d), '[]'::jsonb)
  );
end;
$$;

revoke execute on function public.member_loyalty(uuid) from public, anon;
grant execute on function public.member_loyalty(uuid) to authenticated;

-- ── 4. Using a reward ────────────────────────────────────────────────────

-- Called by the till at the moment of payment, just before the sale is
-- saved. Raises (and the till then charges for the item as normal) when:
--   * the member has no reward that can be used right now   (SQLSTATE LY001)
--   * the item is worth more than reward_max_value          (SQLSTATE LY002)
-- The member row is locked first, so two tills cannot spend one reward.
-- p_id is made by the till; sending the same one again changes nothing.
-- Returns the member's standing afterwards (member_loyalty).
create or replace function public.redeem_loyalty_reward(
  p_id uuid,
  p_member_id uuid,
  p_order_id uuid,
  p_product_id uuid,
  p_value numeric,
  p_staff_id uuid default null,
  p_till_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_standing jsonb;
begin
  if auth.uid() is not null and not is_till_device(auth.uid()) then
    raise exception 'permission denied: till devices only' using errcode = 'insufficient_privilege';
  end if;
  if p_id is null or p_value is null or p_value < 0 then
    raise exception 'A reward needs an id and a value';
  end if;

  perform 1 from members where id = p_member_id for update;
  if not found then
    raise exception 'Member not found';
  end if;

  if exists (select 1 from loyalty_redemptions where id = p_id) then
    return member_loyalty(p_member_id);
  end if;

  v_standing := member_loyalty(p_member_id);
  if coalesce((v_standing->>'rewards_available')::integer, 0) < 1 then
    raise exception 'This member has no reward to use' using errcode = 'LY001';
  end if;
  if p_value > (v_standing->>'reward_max_value')::numeric then
    raise exception 'A reward covers one item up to £%', (v_standing->>'reward_max_value')
      using errcode = 'LY002';
  end if;

  insert into loyalty_redemptions (id, member_id, order_id, product_id, product_name, value, staff_id, till_id)
  values (p_id, p_member_id, p_order_id, p_product_id,
          (select name from products where id = p_product_id),
          round(p_value, 2), p_staff_id, coalesce(p_till_id, 'till-1'));

  return member_loyalty(p_member_id);
end;
$$;

revoke execute on function public.redeem_loyalty_reward(uuid, uuid, uuid, uuid, numeric, uuid, text) from public, anon;
grant execute on function public.redeem_loyalty_reward(uuid, uuid, uuid, uuid, numeric, uuid, text) to authenticated;
