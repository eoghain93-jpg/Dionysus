-- Per-member tab limits.
--
-- Asked for by Nikki: a spending limit on one member's tab. NULL means no
-- limit. Only Admin and Nikki (members.can_unblock_tabs) may set, change
-- or remove one, and only from a session whose PIN this database checked.
--
--   1. members.tab_limit
--   2. set_tab_limit(member, limit): the one way a till can write it
--   3. members_guard_tab_limit: a till, member or anonymous caller cannot
--      write tab_limit any other way, and cannot change can_unblock_tabs
--      at all (until now a till could give itself that permission)
--   4. unblock_tab restated with the same PIN-verified-session rule
--
-- The limit is ENFORCED BY THE TILL, like tab blocks, and not by
-- create_order_with_items. That function also replays sales queued while
-- a till was offline, where the drink has already been served: raising
-- there would wedge the sync queue behind an order that can never be
-- saved. supabase/tests/tab_limit.test.sql asserts a sale over the limit
-- still succeeds here.
--
-- Nothing here touches the audit layer's own functions or triggers, so
-- auditlog.accept_manifest() is not called. The new column is captured
-- like any other (the capture trigger stores whole rows).

-- Adding a column, a constraint and a trigger takes a brief lock on
-- members. If a till is mid-sale for longer than this, fail cleanly
-- (nothing applied) so the migration can simply be run again.
--
-- Everything outside a function body below is schema-qualified, as in
-- 20261207120000: nothing depends on the search_path of whoever applies
-- this.
set local lock_timeout = '10s';

-- ── 1. The column ────────────────────────────────────────────────────────

alter table public.members add column if not exists tab_limit numeric(10,2);

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.members'::regclass
                    and conname = 'members_tab_limit_not_negative') then
    alter table public.members add constraint members_tab_limit_not_negative
      check (tab_limit is null or tab_limit >= 0);
  end if;
end $$;

comment on column public.members.tab_limit is
  'The most this member''s tab may reach, in pounds. NULL = no limit. Set only through set_tab_limit (Admin and Nikki). Enforced by the till before a tab sale, never by create_order_with_items; a balance already above it shows as "Over limit".';

-- ── 2. set_tab_limit ─────────────────────────────────────────────────────

-- Set, change or (p_limit NULL) remove a member's tab limit.
--
-- Who is asking comes from the server-side staff session (auditlog.ctx()),
-- never from anything the browser sends:
--   * a member-app user or an anonymous caller: refused;
--   * a till: the signed-in staff member must have can_unblock_tabs (Admin
--     and Nikki), must have signed in with a PIN this database checked
--     (staff_trust = 'pin', not 'claimed' or 'none') and must have a PIN
--     set;
--   * the SQL editor, a migration or an edge function: not restricted.
--
-- Every refusal is SQLSTATE 42501 (insufficient_privilege): that code is
-- what the till looks for to say "Only Admin or Nikki can set a tab limit
-- — if that is you, sign out and sign in again with your PIN"
-- (src/components/members/TabLimitEditor.jsx).
--
-- tabs.limit_ok tells members_guard_tab_limit (below) that this write is
-- the app's own, the same way unblock_tab uses tabs.unblock_ok.
create or replace function public.set_tab_limit(p_member_id uuid, p_limit numeric)
returns void
language plpgsql
security definer
set search_path = public, auditlog, extensions
as $$
declare
  c auditlog.context := auditlog.ctx();
  v_rows integer;
begin
  if c.actor in ('member', 'anon') then
    raise exception 'permission denied' using errcode = 'insufficient_privilege';
  end if;
  if c.actor = 'till' and not (
       coalesce(c.staff_trust, 'none') = 'pin'
       and exists (select 1 from members
                    where id = c.staff_id and can_unblock_tabs and pin_hash is not null)) then
    raise exception 'Only Admin or Nikki can set a tab limit'
      using errcode = 'insufficient_privilege';
  end if;

  if p_limit is not null and (p_limit < 0 or p_limit = 'NaN'::numeric) then
    raise exception 'A tab limit cannot be less than zero'
      using errcode = 'check_violation';
  end if;

  perform set_config('tabs.limit_ok', 'on', true);
  update members
     set tab_limit = round(p_limit, 2)
   where id = p_member_id;
  get diagnostics v_rows = row_count;
  perform set_config('tabs.limit_ok', '', true);

  if v_rows = 0 then
    raise exception 'Member not found';
  end if;
end;
$$;

revoke execute on function public.set_tab_limit(uuid, numeric) from public, anon;
grant execute on function public.set_tab_limit(uuid, numeric) to authenticated;
