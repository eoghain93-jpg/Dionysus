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
--      or a member's id at all (until now a till could give itself that
--      permission, or move the row that has it onto its own session's id)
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

-- ── 3. The guard ─────────────────────────────────────────────────────────

-- A till, a member-app user or an anonymous caller:
--   * cannot change members.can_unblock_tabs at all. That flag decides who
--     may unblock tabs and set limits, and until now any till session
--     could give itself the flag with a plain UPDATE (or create a new
--     staff member who already had it). It is changed from the SQL editor.
--   * cannot change members.id at all. A staff session names its staff
--     member by id and nothing else (auditlog.staff_sessions.staff_id has
--     no foreign key to members), so "who is signed in" is "whichever row
--     has that id now". A till could create a staff member, give them a
--     first PIN, sign in as them, move that row away and then move Admin's
--     or Nikki's row onto the session's id: the session would then pass
--     for Admin or Nikki, whose PIN was never entered, and the log would
--     name them. Foreign keys only stopped that for a row something
--     already pointed at. No client code changes a member's id.
--   * cannot change members.tab_limit except through set_tab_limit, which
--     says so with tabs.limit_ok.
--
-- "is distinct from", so a row re-sent with both values unchanged (a
-- member form saving the whole row) is fine. A new member is created with
-- neither set: the member form sends neither column.
--
-- The SQL editor, migrations, cron jobs and edge functions are not API
-- callers in this sense (actor 'database' or 'service') and are not
-- restricted.
create or replace function public.members_guard_tab_limit()
returns trigger
language plpgsql
security definer
set search_path = public, auditlog, extensions
as $$
declare
  v_limit_changed boolean;
  v_permission_changed boolean;
  v_id_changed boolean;
begin
  if TG_OP = 'INSERT' then
    v_limit_changed := new.tab_limit is not null;
    v_permission_changed := coalesce(new.can_unblock_tabs, false);
    v_id_changed := false;
  else
    v_limit_changed := new.tab_limit is distinct from old.tab_limit;
    v_permission_changed := new.can_unblock_tabs is distinct from old.can_unblock_tabs;
    v_id_changed := new.id is distinct from old.id;
  end if;

  -- Nothing to judge: do not even work out who is calling.
  if not (v_limit_changed or v_permission_changed or v_id_changed) then
    return new;
  end if;

  if (auditlog.ctx()).actor in ('till', 'member', 'anon') then
    if v_id_changed then
      raise exception 'A member''s id cannot be changed from the till'
        using errcode = 'insufficient_privilege';
    end if;
    if v_permission_changed then
      raise exception 'Who can unblock tabs and set tab limits cannot be changed from the till'
        using errcode = 'insufficient_privilege';
    end if;
    if v_limit_changed and coalesce(current_setting('tabs.limit_ok', true), '') <> 'on' then
      raise exception 'Only Admin or Nikki can set a tab limit'
        using errcode = 'insufficient_privilege';
    end if;
  end if;
  return new;
end;
$$;

-- Column-specific on UPDATE: it fires only when the statement itself names
-- id, tab_limit or can_unblock_tabs, which any direct write of them must.
--
-- THE NAME MATTERS. Postgres fires BEFORE triggers of the same kind in
-- name order, and members_tab_auto_unblock (20261207120000) must fire
-- last. "members_guard_tab_limit" sorts before it (and before
-- members_guard_tab_unblock, which is harmless: the two guards look at
-- different columns). supabase/tests/tab_limit.test.sql asserts the order,
-- and supabase/tests/tab_auto_block.test.sql that nothing fires after
-- members_tab_auto_unblock.
drop trigger if exists members_guard_tab_limit on public.members;
create trigger members_guard_tab_limit
  before insert or update of id, tab_limit, can_unblock_tabs on public.members
  for each row execute function public.members_guard_tab_limit();

-- ── 4. unblock_tab: a PIN-verified session ───────────────────────────────

-- As 20261124120000 (its only earlier definition), plus: for a till, the
-- session must be one whose PIN this database checked (staff_trust =
-- 'pin'). A 'claimed' session is the till's word that someone signed in,
-- and unblocking is a decision only Admin and Nikki may make, so the
-- till's word is not enough.
--
-- What this changes in practice is narrow. A till with no recognised
-- session at all (nobody signed in, "carry on without checking the PIN"
-- after a lock, a session older than auditlog.settings.session_max_hours)
-- was already refused: there is no staff_id to look up. The one caller
-- newly refused is Admin or Nikki on a 'claimed' session, which
-- staff_session_claim only opens when this database cannot read their PIN
-- hash. Setting their PIN again writes one it can read.
--
-- The refusal keeps its SQLSTATE (42501) and its wording: the till shows
-- "Only Admin or Nikki can unblock a tab — if that is you, sign out and
-- sign in again with your PIN" for that code (MemberProfile.jsx,
-- TabsPage.jsx).
--
-- No separate "has a PIN" test here: a 'pin' session is only ever created
-- by staff_sign_in after checking a PIN that exists.
create or replace function public.unblock_tab(p_member_id uuid)
returns void
language plpgsql
security definer
set search_path = public, auditlog, extensions
as $$
declare
  c auditlog.context := auditlog.ctx();
begin
  if c.actor in ('member', 'anon') then
    raise exception 'permission denied' using errcode = 'insufficient_privilege';
  end if;
  if c.actor = 'till' and not (
       coalesce(c.staff_trust, 'none') = 'pin'
       and exists (select 1 from members where id = c.staff_id and can_unblock_tabs)) then
    raise exception 'Only Admin or Nikki can unblock a tab'
      using errcode = 'insufficient_privilege';
  end if;

  perform set_config('tabs.unblock_ok', 'on', true);
  update members
     set tab_blocked = false, tab_blocked_at = null, tab_blocked_by = null
   where id = p_member_id;
  perform set_config('tabs.unblock_ok', '', true);
end;
$$;

revoke execute on function public.unblock_tab(uuid) from public, anon;
grant execute on function public.unblock_tab(uuid) to authenticated;
