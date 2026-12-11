# Per-member Tab Limits (PR B) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Admin or Nikki can put a spending limit on one member's tab, and the till refuses any tab sale that would take that tab over its limit, while paying a tab off is never stopped.

**Architecture:** One additive migration adds `members.tab_limit`, a `set_tab_limit` RPC that only a PIN-verified Admin or Nikki session may use, and a guard trigger that refuses any other till write of `tab_limit` or `can_unblock_tabs`; `unblock_tab` is restated with the same PIN-verified-session rule. The limit is enforced at the till, in the same place as tab blocks (`TillPage.handleCheckout`), from one fresh read of the tab plus this till's unsent tab sales; `create_order_with_items` is deliberately left alone because it also replays sales that have already been served. Settling, part payments, one more and settle, and undo never reach the check.

**Tech Stack:** Postgres (Supabase) migration and plpgsql trigger, plain-SQL tests run by `supabase/tests/local-db.sh`, React 19 + Vite, Zustand, Dexie (IndexedDB), Vitest + Testing Library, PostgREST via supabase-js.

Spec: `docs/superpowers/specs/2026-12-07-tab-december-block-and-limits-design.md`, section "PR B: per-member tab limits" and the PR B parts of "Tests" and "Docs". PR A (`docs/superpowers/plans/2026-12-07-tab-december-block.md`) must already be merged; this plan builds on it and does not redefine anything in it.

---

## Before you start (read once)

**Where you work.** In the worktree `/Users/eoghainmclaughlin/Dionysus/.worktrees/tab-limits`. Do not read or edit the parent checkout `/Users/eoghainmclaughlin/Dionysus`. PR A has merged, so start a new branch from the merged master:

```bash
git fetch origin
git checkout -b feat/tab-limits origin/master
git log --oneline -1 -- supabase/migrations/20261207120000_tab_auto_block.sql
```

The last command must print a commit. If it prints nothing, PR A is not on master yet: stop, this plan cannot start.

**Line numbers.** Line numbers in this plan are from master at `ac9cce6` (before PR A). PR A edited several of the same files, so where a file is marked "moved by PR A" find the place by the quoted text, not by the number.

**JS tests.** `npm install` once in the worktree root if `node_modules` is missing. The npm script is `"test": "vitest --passWithNoTests"` (watch mode), so always pass `--run`:

```bash
npm test -- --run src/lib/tabs.test.js        # one file
npm test -- --run                              # everything (the root config excludes member-app)
```

The member app is not changed by this plan.

**SQL tests.** `supabase/tests/local-db.sh` starts a throwaway local Postgres on a unix socket (never production), applies every file in `supabase/migrations`, then runs `supabase/tests/*.test.sql` in alphabetical order. CI runs neither these nor vitest: they are run by hand.

```bash
supabase/tests/local-db.sh up      # wipe + start cluster + apply ALL migrations
supabase/tests/local-db.sh test    # run every *.test.sql, prints PASS/FAIL per file
supabase/tests/local-db.sh psql    # poke around
supabase/tests/local-db.sh down    # stop and delete
```

Quirks, all read from the script:

- It needs Postgres **server** binaries (`initdb`, `pg_ctl`). It looks in `/usr/lib/postgresql/*/bin`, `/opt/homebrew/opt/postgresql*/bin` and `/usr/local/opt/postgresql*/bin`; if it prints "Postgres server binaries not found; set PGBIN", run it as `PGBIN=/path/to/bin supabase/tests/local-db.sh up`.
- Migrations are applied only by `up`. **After every edit to a migration you must run `up` again** (it deletes the cluster and rebuilds; about a minute). `test` alone re-runs tests against the old schema.
- `audit.test.sql` commits its data and does not clean up, and it runs first. So a new test file must only make claims about its own rows. The new file here is one transaction that is rolled back.
- A failing test prints the psql output; the first `ERROR:` or `ASSERTION FAILED: ...` line is the one that matters.

**Conventions and where they live.**

| Convention | Where to read it |
|---|---|
| Staff-permission RPC + guard trigger (`set_config('tabs.unblock_ok', 'on', true)` around the privileged UPDATE; the trigger refuses till, member and anon callers otherwise) | `supabase/migrations/20261124120000_tab_unblock_admin_only.sql`, extended by PR A in `20261207120000_tab_auto_block.sql` |
| Who is calling (`auditlog.ctx()` returns `actor`, `auth_uid`, `till_id`, `staff_id`, `staff_trust`, `staff_session_id`, `origin_id`, `via`) | `supabase/migrations/20261123120000_audit_log.sql` lines 345-507 |
| How a staff session gets its trust level (`'pin'` from `staff_sign_in`, `'claimed'` from `staff_session_claim`) | same file, lines 1248-1410 |
| `CREATE OR REPLACE FUNCTION` silently drops `security definer` and `set search_path` if you leave them out, and a restated function must restate its `revoke` and `grant` | every restated function in `supabase/migrations` |
| SQL test style (one transaction, `pg_temp.ok`, fake callers, `rollback`) | `supabase/tests/tab_auto_block.test.sql` (PR A), `supabase/tests/tab_late_orders.test.sql` |
| Refusing a tab sale at the till (toast + `logEvent`, nothing written) | `src/pages/TillPage.jsx` `handleCheckout`, the "blocked" branch |
| Client audit events (`logEvent(type, detail, { severity })`; severity 2 or more shows up as needing a look) | `src/lib/audit/log.js` lines 1-22 |
| Audit wording, and the test that every event reads as plain English | `src/lib/audit/describe.js`, `src/lib/audit/describe.test.js` (`cases` table and `expectPlain`) |
| Bundle ahead of migration (a "column does not exist" answer is retried without the new column) | `selectMembers` in `src/lib/members.js`, `isMissingColumn` in `src/lib/tabs.js` |
| Pure wording helpers kept out of `lib/tabs.js` so component tests need no mock | `src/lib/tabBlock.js` (PR A) |

**Facts verified in the code while planning (do not re-derive, but do not contradict):**

1. `auditlog.ctx()` exposes `staff_trust` with the values `'pin'` (this database checked the PIN in `staff_sign_in`), `'claimed'` (the till says the legacy `verify-pin` function accepted it) and `'none'` (nobody signed in, or the session token was not recognised). There is no "has a PIN" field: a PIN is set when `members.pin_hash is not null`.
2. `unblock_tab(uuid)` has exactly one definition, in `20261124120000_tab_unblock_admin_only.sql` lines 26-52. PR A does not restate it. `members_guard_tab_unblock()` was last restated by PR A and is **not** touched here.
3. `BEFORE` row triggers on `members` after PR A, in firing order (Postgres fires same-kind triggers in name order): `aa_audit_guard_fields` (insert, or update of `pin_hash, tab_balance, auth_user_id, last_settled_at`), `members_guard_tab_unblock` (update of `tab_blocked, tab_block_auto, tab_auto_unblocked_at`), `members_tab_auto_unblock` (every update). PR A's test asserts that no `BEFORE UPDATE` trigger sorts after `members_tab_auto_unblock`. The new trigger is named **`members_guard_tab_limit`**, which sorts between `aa_audit_guard_fields` and `members_guard_tab_unblock`. It only compares `tab_limit` and `can_unblock_tabs`, which no other trigger changes, so its position among the guards does not matter, only that it is before `members_tab_auto_unblock`.
4. A column-specific trigger (`before update of tab_limit, can_unblock_tabs`) fires only when the statement's `SET` list names one of those columns. Any direct write of them must name them, so nothing slips past.
5. The member form never sends either column. `MemberFormModal.handleSubmit` (lines 67-78) builds a payload of `name, membership_number, phone, email, membership_tier, renewal_date, notes, favourite_drinks, active` and `upsertMember` (`src/lib/members.js` lines 119-169) sends exactly that as an UPDATE or INSERT. So an ordinary edit never fires the UPDATE trigger, and a new member arrives with `tab_limit` null and `can_unblock_tabs` false. No other client code writes `members` except `setTabBlocked`.
6. The audit manifest (`auditlog.manifest()`, lines 1959-1990) fingerprints only functions in schema `auditlog`, public functions named `staff_*`, `audit_*`, `log_product_price_*`, and the triggers `zz_audit_*` / `aa_audit_*`. Nothing here touches those, so **no `auditlog.accept_manifest()` call**. The new column is captured automatically (`to_jsonb(NEW)`); there is no list of quiet fields in the database. `auditlog.via_is_app_function` looks functions up in `pg_proc`, so `set_tab_limit` counts as the app's own code without being listed anywhere. `supabase/schema.sql` and `supabase/seed.sql` are the original snapshot, already lack `tab_blocked`, and are not updated.
7. A tab sale is the only thing that reaches `handleCheckout` with `paymentMethod === 'tab'`. Settling and part payments go through `settleTab` (`settle_tab` RPC) from `SettleTabModal`; "one more and settle" is `TillPage.handleSettleAndPay`, which calls `settleTab` and then `handleCheckout` with `'cash'` or `'card'`; undo is `undoTabSettlement` (`undo_tab_settlement` RPC). None of them can enter the limit check.
8. A queued sale in IndexedDB is `{ localId, order, items }` (`db.pendingOrders`, written by `saveOrder` in `src/lib/orders.js`), where `order` has `member_id`, `payment_method`, `total_amount`. Members are cached in `db.members` keyed by `id`, as the rows the server sent; `tab_balance` is `numeric(10,2)` in Postgres and arrives as a JSON number, but tests and older code also pass strings, so always wrap it in `Number()`.
9. The service worker caches Supabase GETs (`vite.config.js`, `NetworkFirst`, 5 second timeout). The existing block check only reads when the till believes it is online; the limit check keeps that rule.

**Decisions that differ from the spec's wording, with reasons** (also in the pull request description):

- **Tests live in a new file, `supabase/tests/tab_limit.test.sql`,** not in `audit.test.sql`. `audit.test.sql` is one long script of committed requests whose state each step depends on; a self-contained rolled-back transaction in the style of PR A's test is the better fit. The stale assertion the spec lists under PR B was already fixed by PR A's Task 1 and is not touched again.
- **The cached balance is bumped only for a tab sale the server accepted.** The spec says "bumped after any tab sale" and also "adds this till's queued tab sales". Doing both would count a queued sale twice. So: a sale saved online bumps the cached row; a sale that went to the queue is counted from the queue. Two rounds rung offline still add up.
- **`unblock_tab` gains the PIN-verified-session rule only,** as the spec says ("the same PIN-verified-session requirement"). It does not also check `pin_hash`: a `'pin'` session can only be created by `staff_sign_in` checking a PIN that exists, and PR A's test unblocks as a staff member with no `pin_hash`. `set_tab_limit` checks all three (flag, PIN-verified session, PIN set) as the spec lists.
- **Pure helpers go in `src/lib/tabLimit.js`** (with `src/lib/tabLimit.test.js`), following PR A's `tabBlock.js`, so `OrderPanel`, `TabsPage` and `AdjustTabModal` can use them without their tests mocking `lib/tabs`.
- **The member profile shows an existing limit to all staff** (so they can see why Tab was refused) and shows the Set, Change and Remove buttons only to staff who can unblock.

---

## File Structure

| File | Create / Modify | Responsibility |
|---|---|---|
| `supabase/tests/tab_limit.test.sql` | Create | Every PR B database rule, as one rolled-back transaction |
| `supabase/migrations/20261208120000_tab_limit.sql` | Create | `members.tab_limit`, `set_tab_limit()`, the `members_guard_tab_limit` trigger, `unblock_tab()` restated |
| `src/lib/members.js` | Modify (`MEMBER_COLUMNS`, moved by PR A) | The till reads `tab_limit` |
| `src/lib/members.test.js` | Modify (line 194, moved by PR A) | Column list assertion |
| `src/lib/tabLimit.js` | Create | Pure limit arithmetic in pence and the refusal wording: `hasTabLimit`, `tabAfterSale`, `wouldExceedTabLimit`, `isOverTabLimit`, `overLimitMessage`, `OVER_LIMIT_HINT` |
| `src/lib/tabLimit.test.js` | Create | Tests for the above |
| `src/lib/tabs.js` | Modify | `fetchTabStanding` (replaces `isTabBlocked`), `queuedTabTotal`, `bumpCachedTabBalance`, `setTabLimit` |
| `src/lib/tabs.test.js` | Modify | Tests for those four |
| `src/pages/TillPage.jsx` | Modify (`handleCheckout`, and the member re-read effect PR A added) | The over-limit refusal next to the blocked refusal; bump the cached balance after a stored tab sale; re-read a member who has a limit when they come back onto the sale |
| `src/pages/TillPage.test.jsx` | Modify | Refusal, at-limit, cache fallback, missing column, queued sales, two offline rounds, not-limited routes, the re-read of a limited member |
| `src/components/till/OrderPanel.jsx` | Modify | Tab disabled with "Over tab limit — take cash or card"; "Tab: £B of £L limit" |
| `src/components/till/OrderPanel.test.jsx` | Modify | Tests for the above |
| `src/components/members/TabLimitEditor.jsx` | Create | The "Tab Limit" value with Set, Change and Remove |
| `src/components/members/MemberProfile.jsx` | Modify | Shows `TabLimitEditor`, gated by `useCanUnblockTabs`; the refused-unblock toast says what to do |
| `src/components/members/MemberProfile.test.jsx` | Modify | Gating, set, remove, refused (42501) toast |
| `src/pages/TabsPage.jsx` | Modify (tag block, moved by PR A; the refused-unblock toast) | "Limit £X" and "Over limit" tags; the refused-unblock toast says what to do |
| `src/pages/TabsPage.test.jsx` | Modify | Tests for the tags; the refused-unblock toast wording |
| `src/components/members/AdjustTabModal.jsx` | Modify | Warning and a severity-2 event when adding to a blocked or over-limit tab |
| `src/components/members/AdjustTabModal.test.jsx` | Create | Tests for the warning and the event |
| `src/lib/audit/describe.js` | Modify | Labels for `tab_limit` and `can_unblock_tabs`; titles for a limit set, changed, removed; the two new events |
| `src/lib/audit/describe.test.js` | Modify | Tests for the wording |
| `docs/audit-log.md` | Modify lines 16 and 19 | Mentions limits |
| `public/staff-guide.html` | Modify (after the tip PR A added) | Staff wording |

Not changed, on purpose: `create_order_with_items`, `settle_tab`, `undo_tab_settlement`, `adjust_tab_balance`, `record_tab_payment` (limits are a till rule; none of these is limited); `members_guard_tab_unblock` and `members_tab_auto_unblock` (PR A); `src/lib/orders.js`, `src/lib/sync.js`, `src/lib/db.js` (read only); `MemberFormModal.jsx` (it sends neither guarded column); the member app.

Public names introduced: column `members.tab_limit`; constraint `members_tab_limit_not_negative`; functions `set_tab_limit(uuid, numeric)`, `members_guard_tab_limit()`; trigger `members_guard_tab_limit`; transaction setting `tabs.limit_ok`; `unblock_tab(uuid)` restated; JS exports `hasTabLimit`, `tabAfterSale`, `wouldExceedTabLimit`, `isOverTabLimit`, `overLimitMessage`, `OVER_LIMIT_HINT` (`src/lib/tabLimit.js`), `fetchTabStanding`, `queuedTabTotal`, `bumpCachedTabBalance`, `setTabLimit` (`src/lib/tabs.js`), component `TabLimitEditor`; audit event names `tab.sale_refused_over_limit` (severity 1) and `tab.added_despite_restriction` (severity 2). Removed: JS export `isTabBlocked`.

---

### Task 1: Write the failing database test

**Files:**
- Create: `supabase/tests/tab_limit.test.sql`

The whole test is written now; Tasks 2, 3 and 4 each move the point where it fails further down until it passes.

How the test fakes callers: `auditlog.ctx()` works out who is calling from the settings PostgREST sets (`request.jwt.claims`, `request.headers`, `request.method`, `request.path`) and caches the answer for the transaction in `auditlog.ctx_cache`. The helper `pg_temp.caller` sets those, clears the cache, and switches role. A till is "signed in as" someone by a row in `auditlog.staff_sessions` whose `token_hash` is the SHA-256 of the `x-staff-session` header; the row's `trust` column is what `auditlog.ctx()` returns as `staff_trust`.

- [ ] **Step 1: Create the test file**

```sql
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

-- ── G. The audit layer is undisturbed ────────────────────────────────────

select pg_temp.ok((select count(*) from auditlog.failures) = :failures_before,
  'no audit capture or guard failures were recorded');
select pg_temp.ok(auditlog.manifest() = (select digest from auditlog.manifests order by id desc limit 1),
  'the audit layer''s own code is unchanged, so no manifest re-acceptance is needed');

rollback;
```

- [ ] **Step 2: Run it and see it fail**

```bash
supabase/tests/local-db.sh up && supabase/tests/local-db.sh test
```

Expected: `local db up: NN migrations applied`, `PASS audit.test.sql`, `PASS tab_auto_block.test.sql`, `PASS tab_late_orders.test.sql`, then `FAIL tab_limit.test.sql` with `ERROR:  function "set_tab_limit(uuid, numeric)" does not exist`.

If any of the first three files fails, stop and report it: that is PR A's ground, not this plan's.

- [ ] **Step 3: Commit**

```bash
git add supabase/tests/tab_limit.test.sql
git commit -m "$(cat <<'EOF'
test: per-member tab limits and PIN-verified unblock (failing)

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 2: Migration part 1 — the column and `set_tab_limit`

**Files:**
- Create: `supabase/migrations/20261208120000_tab_limit.sql`

PR A's migration is `20261207120000_tab_auto_block.sql`; `20261208120000` sorts after it.

`set_tab_limit` is modelled on `unblock_tab` (`20261124120000_tab_unblock_admin_only.sql` lines 26-52): same `security definer`, same `search_path`, same refusal of member and anon, same `set_config` switch around the privileged UPDATE, same `revoke` and `grant`. What differs is the permission test for a till, written against the real shape of `auditlog.ctx()`:

- `c.staff_trust = 'pin'`: the session was created by `staff_sign_in`, which checked the PIN in this database. `'claimed'` and `'none'` are refused.
- `members.can_unblock_tabs` for `c.staff_id`: Admin and Nikki.
- `members.pin_hash is not null` for `c.staff_id`: a PIN is set.

- [ ] **Step 1: Create the migration with part 1**

```sql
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
set local lock_timeout = '10s';

-- ── 1. The column ────────────────────────────────────────────────────────

alter table members add column if not exists tab_limit numeric(10,2);

do $$
begin
  if not exists (select 1 from pg_constraint
                  where conrelid = 'public.members'::regclass
                    and conname = 'members_tab_limit_not_negative') then
    alter table members add constraint members_tab_limit_not_negative
      check (tab_limit is null or tab_limit >= 0);
  end if;
end $$;

comment on column members.tab_limit is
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
-- tabs.limit_ok tells members_guard_tab_limit (below) that this write is
-- the app's own, the same way unblock_tab uses tabs.unblock_ok.
create or replace function set_tab_limit(p_member_id uuid, p_limit numeric)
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

revoke execute on function set_tab_limit(uuid, numeric) from public, anon;
grant execute on function set_tab_limit(uuid, numeric) to authenticated;
```

- [ ] **Step 2: Rebuild and run**

```bash
supabase/tests/local-db.sh up && supabase/tests/local-db.sh test
```

Expected: the first three files `PASS`, then `FAIL tab_limit.test.sql` with `ASSERTION FAILED: a till cannot write tab_limit directly` (sections A and B now pass; there is no guard yet).

- [ ] **Step 3: Commit**

```bash
git add supabase/migrations/20261208120000_tab_limit.sql
git commit -m "$(cat <<'EOF'
feat: members.tab_limit and set_tab_limit for Admin and Nikki

A PIN-verified session, the can_unblock_tabs flag and a PIN set are all
required for a till; member and anonymous callers are refused.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 3: Migration part 2 — the guard

**Files:**
- Modify: `supabase/migrations/20261208120000_tab_limit.sql` (append)

A new function and trigger, not an addition to `members_guard_tab_unblock`: that function is PR A's, it fires on UPDATE only, and this rule must also cover INSERT (a till could otherwise create a new staff member who can already unblock tabs, give them a first PIN, and sign in as them).

`is distinct from` on UPDATE, so a statement that re-sends either column unchanged is not refused. On INSERT "changed" means "not the column default": a limit that is not null, or the permission set true.

- [ ] **Step 1: Append part 2 to the migration**

```sql

-- ── 3. The guard ─────────────────────────────────────────────────────────

-- A till, a member-app user or an anonymous caller:
--   * cannot change members.can_unblock_tabs at all. That flag decides who
--     may unblock tabs and set limits, and until now any till session
--     could give itself the flag with a plain UPDATE (or create a new
--     staff member who already had it). It is changed from the SQL editor.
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
create or replace function members_guard_tab_limit()
returns trigger
language plpgsql
security definer
set search_path = public, auditlog, extensions
as $$
declare
  v_limit_changed boolean;
  v_permission_changed boolean;
begin
  if TG_OP = 'INSERT' then
    v_limit_changed := new.tab_limit is not null;
    v_permission_changed := coalesce(new.can_unblock_tabs, false);
  else
    v_limit_changed := new.tab_limit is distinct from old.tab_limit;
    v_permission_changed := new.can_unblock_tabs is distinct from old.can_unblock_tabs;
  end if;

  -- Nothing to judge: do not even work out who is calling.
  if not (v_limit_changed or v_permission_changed) then
    return new;
  end if;

  if (auditlog.ctx()).actor in ('till', 'member', 'anon') then
    if v_permission_changed then
      raise exception 'Who can unblock tabs and set tab limits cannot be changed from the till'
        using errcode = 'insufficient_privilege';
    end if;
    if coalesce(current_setting('tabs.limit_ok', true), '') <> 'on' then
      raise exception 'Only Admin or Nikki can set a tab limit'
        using errcode = 'insufficient_privilege';
    end if;
  end if;
  return new;
end;
$$;

-- Column-specific on UPDATE: it fires only when the statement itself names
-- tab_limit or can_unblock_tabs, which any direct write of them must.
--
-- THE NAME MATTERS. Postgres fires BEFORE triggers of the same kind in
-- name order, and members_tab_auto_unblock (20261207120000) must fire
-- last. "members_guard_tab_limit" sorts before it (and before
-- members_guard_tab_unblock, which is harmless: the two guards look at
-- different columns). supabase/tests/tab_limit.test.sql asserts the order.
drop trigger if exists members_guard_tab_limit on members;
create trigger members_guard_tab_limit
  before insert or update of tab_limit, can_unblock_tabs on members
  for each row execute function members_guard_tab_limit();
```

- [ ] **Step 2: Rebuild and run**

```bash
supabase/tests/local-db.sh up && supabase/tests/local-db.sh test
```

Expected: the first three files `PASS` (in particular `tab_auto_block.test.sql`, whose "no other BEFORE UPDATE trigger on members fires after it" assertion would catch a badly named trigger), then `FAIL tab_limit.test.sql` with `ASSERTION FAILED: a claimed session cannot unblock a tab, even as Nikki` (sections A to E now pass).

- [ ] **Step 3: Commit**

```bash
git add supabase/migrations/20261208120000_tab_limit.sql
git commit -m "$(cat <<'EOF'
feat: a till cannot write tab_limit or can_unblock_tabs directly

members_guard_tab_limit covers new members as well as edits; unchanged
values re-sent by a member form are not refused.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 4: Migration part 3 — `unblock_tab` needs a PIN-verified session

**Files:**
- Modify: `supabase/migrations/20261208120000_tab_limit.sql` (append)

Restated from its only definition (`20261124120000_tab_unblock_admin_only.sql` lines 26-52), with its `security definer`, its `search_path`, its `revoke` and its `grant`. One difference and nothing else: the till test also requires `staff_trust = 'pin'`.

The UPDATE is unchanged. It still does not name `tab_block_auto`; PR A's `members_tab_auto_unblock` trigger clears that flag for it.

- [ ] **Step 1: Append part 3 to the migration**

```sql

-- ── 4. unblock_tab: a PIN-verified session ───────────────────────────────

-- As 20261124120000, plus: for a till, the session must be one whose PIN
-- this database checked (staff_trust = 'pin'). A 'claimed' session is the
-- till's word that someone signed in, and unblocking is a decision only
-- Admin and Nikki may make, so the till's word is not enough.
--
-- No separate "has a PIN" test here: a 'pin' session is only ever created
-- by staff_sign_in after checking a PIN that exists.
create or replace function unblock_tab(p_member_id uuid)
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

revoke execute on function unblock_tab(uuid) from public, anon;
grant execute on function unblock_tab(uuid) to authenticated;
```

- [ ] **Step 2: Rebuild and run**

```bash
supabase/tests/local-db.sh up && supabase/tests/local-db.sh test
```

Expected:

```
PASS audit.test.sql
PASS tab_auto_block.test.sql
PASS tab_late_orders.test.sql
PASS tab_limit.test.sql
```

- [ ] **Step 3: Commit**

```bash
git add supabase/migrations/20261208120000_tab_limit.sql
git commit -m "$(cat <<'EOF'
feat: unblock_tab requires a PIN-verified staff session

Restated from 20261124120000 with its hardening, revoke and grant.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 5: `MEMBER_COLUMNS` gains `tab_limit`

**Files:**
- Modify: `src/lib/members.js` (`MEMBER_COLUMNS`, lines 15-16 before PR A; PR A added a third line)
- Test: `src/lib/members.test.js` (line 194, edited by PR A)

A till can load this bundle before the migration lands. That is already handled: `selectMembers` retries with `*` when PostgREST answers "column does not exist", and the existing test "falls back to * ... on a database missing a listed column" covers it.

Every member the till looks up is cached in IndexedDB as the server sent it, so once this column is listed the cached rows carry `tab_limit` too. That is what the offline check in Task 8 reads.

- [ ] **Step 1: Make the test fail**

In `src/lib/members.test.js`, find the column list (PR A left it as):

```js
    for (const column of ['id', 'name', 'membership_number', 'tab_balance', 'tab_blocked', 'tab_block_auto', 'renewal_date', 'active']) {
```

and change it to:

```js
    for (const column of ['id', 'name', 'membership_number', 'tab_balance', 'tab_blocked', 'tab_block_auto', 'tab_limit', 'renewal_date', 'active']) {
```

- [ ] **Step 2: Run it**

```bash
npm test -- --run src/lib/members.test.js
```

Expected: 1 failed (`expected [ 'id', 'name', ... ] to include 'tab_limit'`).

- [ ] **Step 3: Add the column**

In `src/lib/members.js`, find (as PR A left it):

```js
export const MEMBER_COLUMNS = 'id, name, membership_number, phone, email, membership_tier, tab_balance, renewal_date, '
  + 'favourite_drinks, notes, active, created_at, auth_user_id, last_settled_at, tab_blocked, tab_blocked_at, tab_blocked_by, '
  + 'tab_block_auto'
```

and replace it with:

```js
export const MEMBER_COLUMNS = 'id, name, membership_number, phone, email, membership_tier, tab_balance, renewal_date, '
  + 'favourite_drinks, notes, active, created_at, auth_user_id, last_settled_at, tab_blocked, tab_blocked_at, tab_blocked_by, '
  + 'tab_block_auto, tab_limit'
```

- [ ] **Step 4: Run it**

```bash
npm test -- --run src/lib/members.test.js
```

Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/lib/members.js src/lib/members.test.js
git commit -m "$(cat <<'EOF'
feat: the till reads members.tab_limit

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 6: Limit arithmetic and wording (`src/lib/tabLimit.js`)

**Files:**
- Create: `src/lib/tabLimit.js`
- Test: `src/lib/tabLimit.test.js`

Pure: no Supabase client and no IndexedDB, so `OrderPanel`, `TabsPage`, `MemberProfile` and `AdjustTabModal` can import it and their tests need no new mock (the same reason PR A made `src/lib/tabBlock.js`).

Money is compared in whole pence. In floating point `0.1 + 0.2` is `0.30000000000000004`, which is "over" a limit of `0.3`; a round that lands exactly on the limit must be allowed.

- [ ] **Step 1: Write the failing test**

Create `src/lib/tabLimit.test.js`:

```js
// src/lib/tabLimit.test.js
import { describe, it, expect } from 'vitest'
import {
  hasTabLimit, tabAfterSale, wouldExceedTabLimit, isOverTabLimit, overLimitMessage, OVER_LIMIT_HINT,
} from './tabLimit'

describe('hasTabLimit', () => {
  it('is true for a number, including zero and a number sent as text', () => {
    expect(hasTabLimit(50)).toBe(true)
    expect(hasTabLimit(0)).toBe(true)
    expect(hasTabLimit('50.00')).toBe(true)
  })

  it('is false when there is no limit', () => {
    expect(hasTabLimit(null)).toBe(false)
    expect(hasTabLimit(undefined)).toBe(false)
    expect(hasTabLimit('')).toBe(false)
    expect(hasTabLimit('not a number')).toBe(false)
    expect(hasTabLimit(NaN)).toBe(false)
  })
})

describe('tabAfterSale', () => {
  it('adds in pence, so pounds-and-pence never drift', () => {
    expect(tabAfterSale(0.1, 0.2)).toBe(0.3)
    expect(tabAfterSale(15, 19.8)).toBe(34.8)
    expect(tabAfterSale('12.50', 7.4)).toBe(19.9)
  })

  it('treats a missing balance as nothing owed', () => {
    expect(tabAfterSale(null, 5)).toBe(5)
    expect(tabAfterSale(undefined, 5)).toBe(5)
  })
})

describe('wouldExceedTabLimit', () => {
  it('refuses a sale that would take the tab over the limit', () => {
    expect(wouldExceedTabLimit(15, 19.8, 30)).toBe(true)
    expect(wouldExceedTabLimit(29.99, 0.02, 30)).toBe(true)
  })

  it('allows a sale that lands exactly on the limit', () => {
    expect(wouldExceedTabLimit(10.2, 19.8, 30)).toBe(false)
    // 0.1 + 0.2 is 0.30000000000000004 in floating point
    expect(wouldExceedTabLimit(0.1, 0.2, 0.3)).toBe(false)
    expect(wouldExceedTabLimit(19.99, 0.01, 20)).toBe(false)
  })

  it('allows a sale under the limit', () => {
    expect(wouldExceedTabLimit(0, 5, 30)).toBe(false)
  })

  it('stops every further tab sale when the limit is below what is already owed', () => {
    expect(wouldExceedTabLimit(40, 0.01, 30)).toBe(true)
  })

  it('a limit of zero means nothing can go on the tab', () => {
    expect(wouldExceedTabLimit(0, 0.01, 0)).toBe(true)
  })

  it('never refuses when there is no limit', () => {
    expect(wouldExceedTabLimit(500, 500, null)).toBe(false)
    expect(wouldExceedTabLimit(500, 500, undefined)).toBe(false)
    expect(wouldExceedTabLimit(500, 500, '')).toBe(false)
  })

  it('reads balances and limits sent as text', () => {
    expect(wouldExceedTabLimit('15.00', 19.8, '30.00')).toBe(true)
    expect(wouldExceedTabLimit('10.20', 19.8, '30.00')).toBe(false)
  })
})

describe('isOverTabLimit', () => {
  it('is true only when the balance is already past the limit', () => {
    expect(isOverTabLimit(25, 20)).toBe(true)
    expect(isOverTabLimit(20, 20)).toBe(false)
    expect(isOverTabLimit(5, 20)).toBe(false)
    expect(isOverTabLimit(500, null)).toBe(false)
  })
})

describe('wording', () => {
  it('tells staff what the tab would reach, the limit, and what to do', () => {
    expect(overLimitMessage('Alice', 34.8, 30))
      .toBe("This would take Alice's tab to £34.80 — over their £30.00 limit. Take cash or card")
  })

  it('has the line shown under a disabled Tab button', () => {
    expect(OVER_LIMIT_HINT).toBe('Over tab limit — take cash or card')
  })
})
```

- [ ] **Step 2: Run it**

```bash
npm test -- --run src/lib/tabLimit.test.js
```

Expected: FAIL, `Failed to resolve import "./tabLimit"`.

- [ ] **Step 3: Write the module**

Create `src/lib/tabLimit.js`:

```js
// src/lib/tabLimit.js
//
// Tab limits (members.tab_limit): the most a member's tab may reach, set
// by Admin or Nikki. No limit is stored as null.
//
// Pure: no database client and no local cache, so any component can use it
// and its tests need no mocks. The reads that feed it are in lib/tabs.js
// (fetchTabStanding, queuedTabTotal).
//
// The limit is checked by the till before a TAB SALE only. Paying a tab
// (settle, part payment, one more and settle) and undoing a payment are
// never limited.

// Whole pence. Money is never compared as floating-point pounds:
// 0.1 + 0.2 is 0.30000000000000004, which would be "over" a 0.30 limit.
const pence = amount => Math.round((Number(amount) || 0) * 100)

/** Is a limit set? null, undefined, '' and anything that is not a number mean no limit. Zero is a limit. */
export function hasTabLimit(limit) {
  return limit !== null && limit !== undefined && limit !== '' && Number.isFinite(Number(limit))
}

/** What the tab would stand at with `amount` added, in pounds, exact to the penny. */
export function tabAfterSale(balance, amount) {
  return (pence(balance) + pence(amount)) / 100
}

/**
 * Would putting `saleTotal` on a tab that stands at `balance` take it over
 * `limit`? Landing exactly on the limit is allowed. A limit below the
 * current balance refuses every further tab sale. Never true with no limit.
 */
export function wouldExceedTabLimit(balance, saleTotal, limit) {
  if (!hasTabLimit(limit)) return false
  return pence(balance) + pence(saleTotal) > pence(limit)
}

/** Is the tab already past its limit? (The "Over limit" tag.) */
export function isOverTabLimit(balance, limit) {
  return wouldExceedTabLimit(balance, 0, limit)
}

/** The toast when the till refuses a tab sale for being over the limit. */
export function overLimitMessage(name, wouldBe, limit) {
  return `This would take ${name}'s tab to £${Number(wouldBe).toFixed(2)} — over their £${Number(limit).toFixed(2)} limit. Take cash or card`
}

/** Shown under the payment buttons while Tab is disabled for the limit. */
export const OVER_LIMIT_HINT = 'Over tab limit — take cash or card'
```

- [ ] **Step 4: Run it**

```bash
npm test -- --run src/lib/tabLimit.test.js
```

Expected: 14 passed.

- [ ] **Step 5: Commit**

```bash
git add src/lib/tabLimit.js src/lib/tabLimit.test.js
git commit -m "$(cat <<'EOF'
feat: tab limit arithmetic in pence and the refusal wording

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 7: Reads and writes for limits in `src/lib/tabs.js`

**Files:**
- Modify: `src/lib/tabs.js` (imports at lines 2-3; add after `isTabBlocked`, which ends at line 121 before PR A)
- Test: `src/lib/tabs.test.js`

Four functions. `isTabBlocked` stays for now: `TillPage.jsx` still imports it, and Task 8 removes it in the same commit that stops using it.

| Function | What it does |
|---|---|
| `fetchTabStanding(member_id)` | One fresh read of `tab_blocked, tab_balance, tab_limit`. `null` if the read fails (the caller falls back to the row it already has). If `tab_limit` does not exist yet, asks again without it (as `tab_balance, tab_blocked`, deliberately not the same request as PR A's `tabBlockAfterPayment`, which the service worker caches by URL) and answers with `tab_limit: null`. Never throws. |
| `queuedTabTotal(member_id)` | The total of this till's unsent tab sales for that member, from `db.pendingOrders`. `0` if the queue cannot be read. Never throws. |
| `bumpCachedTabBalance(member_id, amount)` | Adds `amount` to the member's cached row in `db.members`. Does nothing if the member is not cached. Never throws. |
| `setTabLimit(member_id, limit)` | Calls the `set_tab_limit` RPC. `limit` is pounds, or `null` to remove. Throws the Supabase error (code `42501` when refused). |

The name `tabStanding` is already taken in this file by the overdue-days helper (lines 14-18). `fetchTabStanding` is a different thing and is the name the design uses; the comment above it says so.

- [ ] **Step 1: Write the failing tests**

In `src/lib/tabs.test.js`:

(a) Directly after the `vi.mock('./supabase', ...)` block at the top (lines 4-7), add a mock of the local database and import it:

```js
vi.mock('./db', () => ({
  db: {
    pendingOrders: { toArray: vi.fn() },
    members: { get: vi.fn(), put: vi.fn() },
  },
}))
import { db } from './db'
```

(b) Replace the import from `./tabs` (as PR A left it):

```js
import {
  canUnblockTabs,
  fetchOpenTabs, fetchTabOrders, adjustTabBalance, removeOrderFromTab, applyTabDelta,
  tabStanding, fetchTabAges, setTabBlocked, isTabBlocked, TAB_OVERDUE_DAYS, tabBlockAfterPayment,
} from './tabs'
```

with:

```js
import {
  canUnblockTabs,
  fetchOpenTabs, fetchTabOrders, adjustTabBalance, removeOrderFromTab, applyTabDelta,
  tabStanding, fetchTabAges, setTabBlocked, isTabBlocked, TAB_OVERDUE_DAYS, tabBlockAfterPayment,
  fetchTabStanding, queuedTabTotal, bumpCachedTabBalance, setTabLimit,
} from './tabs'
```

(c) Replace the file's `beforeEach` (line 15):

```js
beforeEach(() => supabase.__reset())
```

with:

```js
beforeEach(() => {
  supabase.__reset()
  db.pendingOrders.toArray.mockReset().mockResolvedValue([])
  db.members.get.mockReset().mockResolvedValue(undefined)
  db.members.put.mockReset().mockResolvedValue(undefined)
})
```

(d) At the very end of the file, add:

```js
describe('fetchTabStanding', () => {
  it('reads the block, the balance and the limit in one go, as numbers', async () => {
    supabase.__configure({ members: { data: { tab_blocked: false, tab_balance: '12.50', tab_limit: '50.00' } } })
    expect(await fetchTabStanding('m1')).toEqual({ tab_blocked: false, tab_balance: 12.5, tab_limit: 50 })
    const chain = supabase.__chain('members')
    expect(chain.select).toHaveBeenCalledWith('tab_blocked, tab_balance, tab_limit')
    expect(chain.eq).toHaveBeenCalledWith('id', 'm1')
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })

  it('answers null for the limit when the member has none', async () => {
    supabase.__configure({ members: { data: { tab_blocked: true, tab_balance: 0, tab_limit: null } } })
    expect(await fetchTabStanding('m1')).toEqual({ tab_blocked: true, tab_balance: 0, tab_limit: null })
  })

  it('keeps a limit of zero as a limit', async () => {
    supabase.__configure({ members: { data: { tab_blocked: false, tab_balance: 0, tab_limit: 0 } } })
    expect(await fetchTabStanding('m1')).toEqual({ tab_blocked: false, tab_balance: 0, tab_limit: 0 })
  })

  it('falls back to the block alone on a database that has no tab_limit column yet', async () => {
    supabase.__configure({
      members: [
        { data: null, error: { code: '42703', message: 'column members.tab_limit does not exist' } },
        { data: { tab_blocked: true, tab_balance: 3 } },
      ],
    })
    expect(await fetchTabStanding('m1')).toEqual({ tab_blocked: true, tab_balance: 3, tab_limit: null })
    // Not 'tab_blocked, tab_balance': that exact request is tabBlockAfterPayment's.
    expect(supabase.__chain('members', 1).select).toHaveBeenCalledWith('tab_balance, tab_blocked')
  })

  it('answers null when the read fails, so the caller can use the row it already has', async () => {
    supabase.__configure({ members: { data: null, error: { message: 'offline' } } })
    expect(await fetchTabStanding('m1')).toBeNull()
  })

  it('never throws', async () => {
    supabase.from.mockImplementationOnce(() => { throw new Error('boom') })
    expect(await fetchTabStanding('m1')).toBeNull()
  })
})

describe('queuedTabTotal', () => {
  it('adds up this till\'s unsent TAB sales for that member only, in pence', async () => {
    db.pendingOrders.toArray.mockResolvedValue([
      { localId: 1, order: { member_id: 'm1', payment_method: 'tab', total_amount: 0.1 }, items: [] },
      { localId: 2, order: { member_id: 'm1', payment_method: 'tab', total_amount: 0.2 }, items: [] },
      { localId: 3, order: { member_id: 'm1', payment_method: 'card', total_amount: 9 }, items: [] },
      { localId: 4, order: { member_id: 'm2', payment_method: 'tab', total_amount: 7 }, items: [] },
      { localId: 5, order: { member_id: null, payment_method: 'cash', total_amount: 3 }, items: [] },
    ])
    expect(await queuedTabTotal('m1')).toBe(0.3)
  })

  it('is zero when nothing is queued', async () => {
    expect(await queuedTabTotal('m1')).toBe(0)
  })

  it('is zero, and does not throw, when the queue cannot be read', async () => {
    db.pendingOrders.toArray.mockRejectedValue(new Error('no IndexedDB'))
    expect(await queuedTabTotal('m1')).toBe(0)
  })
})

describe('bumpCachedTabBalance', () => {
  it('adds the sale to the cached balance, leaving the rest of the row alone', async () => {
    db.members.get.mockResolvedValue({ id: 'm1', name: 'Alice', tab_balance: 10.1, tab_limit: 30 })
    await bumpCachedTabBalance('m1', 0.2)
    expect(db.members.get).toHaveBeenCalledWith('m1')
    expect(db.members.put).toHaveBeenCalledWith({ id: 'm1', name: 'Alice', tab_balance: 10.3, tab_limit: 30 })
  })

  it('does nothing for a member this till has not cached', async () => {
    await bumpCachedTabBalance('m1', 5)
    expect(db.members.put).not.toHaveBeenCalled()
  })

  it('never throws', async () => {
    db.members.get.mockRejectedValue(new Error('no IndexedDB'))
    await expect(bumpCachedTabBalance('m1', 5)).resolves.toBeUndefined()
  })
})

describe('setTabLimit', () => {
  it('sets a limit through the set_tab_limit RPC, which checks who may', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: null })
    await setTabLimit('m1', 50)
    expect(supabase.rpc).toHaveBeenCalledWith('set_tab_limit', { p_member_id: 'm1', p_limit: 50 })
    expect(supabase.__chain('members')).toBeUndefined()
  })

  it('removes a limit by sending null', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: null })
    await setTabLimit('m1', null)
    expect(supabase.rpc).toHaveBeenCalledWith('set_tab_limit', { p_member_id: 'm1', p_limit: null })
  })

  it('passes on a refusal', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'Only Admin or Nikki can set a tab limit' } })
    await expect(setTabLimit('m1', 50)).rejects.toThrow('Only Admin or Nikki')
  })
})
```

- [ ] **Step 2: Run them**

```bash
npm test -- --run src/lib/tabs.test.js
```

Expected: FAIL. The new tests fail with `fetchTabStanding is not a function` (and the same for the other three); every existing test still passes.

- [ ] **Step 3: Add the imports**

In `src/lib/tabs.js`, replace lines 2-3:

```js
import { supabase } from './supabase'
import { selectMembers } from './members'
```

with:

```js
import { supabase } from './supabase'
import { db } from './db'
import { selectMembers } from './members'
import { hasTabLimit, tabAfterSale } from './tabLimit'
```

- [ ] **Step 4: Add the four functions**

In `src/lib/tabs.js`, directly after the closing brace of `isTabBlocked` (and before PR A's comment that begins `// After a payment on a BLOCKED tab`), add:

```js

// Fresh read right before a tab sale: is the tab blocked, what does it
// stand at, and is there a limit on it (members.tab_limit, set by Admin or
// Nikki). The member on the order may have been looked up before another
// till blocked them, took a payment or rang another round.
//
// (Not to be confused with tabStanding above, which is how long a tab has
// gone unpaid.)
//
//   { tab_blocked, tab_balance, tab_limit }   tab_limit null = no limit
//   null                                      the read failed
//
// Never throws. On null the caller uses the member row it already has:
// a network blip must neither stop a sale nor skip the check. On a
// database that has no tab_limit column yet (this bundle can reach a till
// before the migration lands) it asks again without it and answers "no
// limit", which leaves the block check working exactly as before.
export async function fetchTabStanding(member_id) {
  const read = columns => supabase.from('members').select(columns).eq('id', member_id).single()
  try {
    let { data, error } = await read('tab_blocked, tab_balance, tab_limit')
    // Columns in this order on purpose. The service worker caches Supabase
    // GETs by URL, and 'tab_blocked, tab_balance' is the request
    // tabBlockAfterPayment makes after a payment: a refused sale's answer
    // cached under that URL could be served back to it as "still blocked".
    if (isMissingColumn(error)) ({ data, error } = await read('tab_balance, tab_blocked'))
    if (error || !data) return null
    return {
      tab_blocked: !!data.tab_blocked,
      tab_balance: Number(data.tab_balance) || 0,
      tab_limit: hasTabLimit(data.tab_limit) ? Number(data.tab_limit) : null,
    }
  } catch {
    return null
  }
}

// Tab sales this till has rung for a member and not yet sent (the offline
// queue, db.pendingOrders: see saveOrder in lib/orders.js). The server
// knows nothing of them, so they are in no balance it has given us; the
// limit check adds them on. Never throws: 0 when the queue cannot be read.
export async function queuedTabTotal(member_id) {
  try {
    const pending = await db.pendingOrders.toArray()
    return pending.reduce(
      (sum, { order }) => (order?.member_id === member_id && order?.payment_method === 'tab'
        ? tabAfterSale(sum, order.total_amount)
        : sum),
      0,
    )
  } catch {
    return 0
  }
}

// After a tab sale the SERVER has accepted, add it to this till's cached
// copy of the member (db.members), so that if the till then goes offline
// the next round is checked against a balance that includes this one.
// Only for sales saved online: a sale that went to the offline queue is
// counted from the queue instead (queuedTabTotal), and doing both would
// count it twice. Never throws; the cache is only a fallback.
export async function bumpCachedTabBalance(member_id, amount) {
  try {
    const row = await db.members.get(member_id)
    if (!row) return
    await db.members.put({ ...row, tab_balance: tabAfterSale(row.tab_balance, amount) })
  } catch {
    // no local cache, or it cannot be written
  }
}

// Set, change or (limit = null) remove a member's tab limit, in pounds.
// Goes through the set_tab_limit RPC, which only lets Admin and Nikki
// (members.can_unblock_tabs) do it, from a PIN-verified staff session.
// Throws the database's error: code '42501' means "not allowed".
export async function setTabLimit(member_id, limit) {
  const { error } = await supabase.rpc('set_tab_limit', { p_member_id: member_id, p_limit: limit })
  if (error) throw error
}
```

(`isMissingColumn` is a function declaration further down the same file, line 129 before PR A, so it is in scope here.)

- [ ] **Step 5: Run them**

```bash
npm test -- --run src/lib/tabs.test.js
```

Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add src/lib/tabs.js src/lib/tabs.test.js
git commit -m "$(cat <<'EOF'
feat: read a tab's standing, count unsent tab sales, set a tab limit

fetchTabStanding answers null on a failed read and drops tab_limit on a
database that does not have the column yet.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 8: The till refuses a tab sale over the limit

**Files:**
- Modify: `src/pages/TillPage.jsx` (the `lib/tabs` import on line 8 as PR A left it; `handleCheckout`, lines 162-251 before PR A; the effect PR A's Task 13 Step 4 added, which begins with the comment `// A block can now lift without this till doing it`)
- Modify: `src/lib/tabs.js` (remove `isTabBlocked`)
- Test: `src/pages/TillPage.test.jsx`, `src/lib/tabs.test.js`

What the check does, in order, and only when `paymentMethod === 'tab'` with a member on the sale:

1. If the member row on the order already says blocked, refuse as today, without asking the server.
2. Otherwise, if the till is online, one `fetchTabStanding` read. If the till is offline, or the read fails, the member row on the order is used instead.
3. Blocked (fresh or cached): refuse exactly as today (`tab.sale_refused_blocked`).
4. If there is a limit: balance + this till's unsent tab sales for the member + this round, compared in pence. Over: toast, `tab.sale_refused_over_limit`, nothing written, the order stays on the till.

Why nothing else can be limited: `handleSettleAndPay` (one more and settle) calls `handleCheckout` with `'cash'` or `'card'`; `SettleTabModal` and Fix Payment's Undo never call it at all.

The member on the order is a snapshot held in `tillStore` (`activeMember`, `src/stores/tillStore.js` line 105). It survives leaving the Till page (`src/App.jsx` lines 21-24 unmount `TillPage`, not the store) and a parked order brings an old one back (`resumeOrder`, `tillStore.js` line 368). Task 9 greys the Tab button out from that snapshot, and a greyed-out button can never reach the fresh read in `handleCheckout`. So a member who has a limit is re-read whenever they come onto the sale or the Till page reopens (Step 5b), the same way PR A re-reads a blocked member. Without it: staff see "Over tab limit", Nikki raises the limit on Members (or the member pays some off on the Tabs page), staff come back, and Tab is still grey.

After a tab sale the server stored (`saved === 'online'`), the cached member row and the "Sale complete" snapshot are bumped by the round, so "Same again" a moment later, or the next lookup if the till has just gone offline, starts from the right figure. A sale that went to the queue is not bumped: `queuedTabTotal` counts it.

- [ ] **Step 1: Update the mocks and write the failing tests**

In `src/pages/TillPage.test.jsx`:

(a) Replace the `../lib/tabs` mock (as PR A left it):

```js
vi.mock('../lib/tabs', () => ({
  fetchTabAges: vi.fn().mockResolvedValue({}),
  isTabBlocked: vi.fn().mockResolvedValue(false),
  tabBlockAfterPayment: vi.fn().mockResolvedValue(null),
}))
```

with:

```js
vi.mock('../lib/tabs', () => ({
  fetchTabAges: vi.fn().mockResolvedValue({}),
  fetchTabStanding: vi.fn().mockResolvedValue(null),
  queuedTabTotal: vi.fn().mockResolvedValue(0),
  bumpCachedTabBalance: vi.fn().mockResolvedValue(undefined),
  tabBlockAfterPayment: vi.fn().mockResolvedValue(null),
}))
```

(b) Replace the import PR A added:

```js
import { tabBlockAfterPayment } from '../lib/tabs'
```

with:

```js
import { tabBlockAfterPayment, fetchTabStanding, queuedTabTotal, bumpCachedTabBalance } from '../lib/tabs'
import { useSyncStore } from '../stores/syncStore'
```

(c) Replace the file's top-level `beforeEach` (as PR A left it: its Task 13 added the `tabBlockAfterPayment` line, and that line stays, because `vi.clearAllMocks()` keeps implementations and a `'lifted'` or `'still_blocked'` answer set in one test would otherwise leak into every later one):

```js
beforeEach(() => {
  vi.clearAllMocks()
  saveOrder.mockResolvedValue('online')
  printReceipt.mockResolvedValue(undefined)
  getPrinterIp.mockReturnValue('192.168.1.100')
  tabBlockAfterPayment.mockResolvedValue(null)
  useToastStore.setState({ toasts: [] })
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
})
```

with:

```js
beforeEach(() => {
  vi.clearAllMocks()
  saveOrder.mockResolvedValue('online')
  printReceipt.mockResolvedValue(undefined)
  getPrinterIp.mockReturnValue('192.168.1.100')
  tabBlockAfterPayment.mockResolvedValue(null)
  // null = "the fresh read failed": the till falls back to the member row it has.
  fetchTabStanding.mockResolvedValue(null)
  queuedTabTotal.mockResolvedValue(0)
  bumpCachedTabBalance.mockResolvedValue(undefined)
  useSyncStore.setState({ isOnline: true })
  useToastStore.setState({ toasts: [] })
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
})
```

(d) Inside `describe('TillPage — blocked tab', ...)`, after the test "logs no refusal when the same member pays by card", add:

```jsx
  it('refuses when a fresh read finds the tab was blocked after the member was put on the sale', async () => {
    fetchTabStanding.mockResolvedValue({ tab_blocked: true, tab_balance: 20, tab_limit: null })
    renderTill({ activeMember: { id: 'm1', name: 'Alice', tab_balance: 20, tab_blocked: false } })
    logEvent.mockClear()
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Pay Tab' })[0]) })
    expect(fetchTabStanding).toHaveBeenCalledWith('m1')
    expect(saveOrder).not.toHaveBeenCalled()
    expect(useTillStore.getState().activeMember).toMatchObject({ tab_blocked: true })
    expect(eventsOfType('tab.sale_refused_blocked')).toEqual([
      ['tab.sale_refused_blocked', { member_id: 'm1', member_name: 'Alice', total: 19.8 }, { severity: 1 }],
    ])
  })

  it('does not ask the server when the member on the sale is already known to be blocked', async () => {
    renderTill({ activeMember: blockedMember })
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Pay Tab' })[0]) })
    expect(fetchTabStanding).not.toHaveBeenCalled()
  })
```

(e) Directly after the closing `})` of `describe('TillPage — blocked tab', ...)`, add this new `describe`. The order on the till in these tests is two Guinness and a lager: £19.80.

```jsx
describe('TillPage — tab limit', () => {
  const alice = { id: 'm1', name: 'Alice', membership_number: 'M0001', tab_balance: 5, tab_limit: 30 }
  const payTab = () =>
    act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Pay Tab' })[0]) })
  const hasToast = message =>
    useToastStore.getState().toasts.some(t => t.message === message && t.type === 'error')

  it('refuses a tab sale that would go over the limit: nothing saved, a toast, and the attempt logged', async () => {
    fetchTabStanding.mockResolvedValue({ tab_blocked: false, tab_balance: 15, tab_limit: 30 })
    renderTill({ activeMember: alice })
    logEvent.mockClear()
    await payTab()
    expect(saveOrder).not.toHaveBeenCalled()
    expect(printReceipt).not.toHaveBeenCalled()
    expect(useTillStore.getState().orderItems).toHaveLength(2)
    expect(hasToast("This would take Alice's tab to £34.80 — over their £30.00 limit. Take cash or card")).toBe(true)
    expect(logEvent.mock.calls).toEqual([
      ['tab.sale_refused_over_limit', {
        member_id: 'm1', member_name: 'Alice', total: 19.8, balance: 15, limit: 30, would_be: 34.8,
      }, { severity: 1 }],
    ])
    // The member on the order now shows what the server said.
    expect(useTillStore.getState().activeMember).toMatchObject({ id: 'm1', tab_balance: 15, tab_limit: 30 })
  })

  it('allows a sale that lands exactly on the limit', async () => {
    fetchTabStanding.mockResolvedValue({ tab_blocked: false, tab_balance: 10.2, tab_limit: 30 })
    renderTill({ activeMember: alice })
    await payTab()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(saveOrder.mock.calls[0][0]).toMatchObject({ member_id: 'm1', payment_method: 'tab', total_amount: 19.8 })
    expect(eventsOfType('tab.sale_refused_over_limit')).toEqual([])
  })

  it('a limit below what is already owed stops any further tab sale', async () => {
    fetchTabStanding.mockResolvedValue({ tab_blocked: false, tab_balance: 40, tab_limit: 30 })
    renderTill({ activeMember: alice })
    await payTab()
    expect(saveOrder).not.toHaveBeenCalled()
    expect(hasToast("This would take Alice's tab to £59.80 — over their £30.00 limit. Take cash or card")).toBe(true)
  })

  it('falls back to the member row it has when the fresh read fails, rather than skipping the check', async () => {
    fetchTabStanding.mockResolvedValue(null)
    renderTill({ activeMember: { ...alice, tab_balance: 15 } })
    logEvent.mockClear()
    await payTab()
    expect(fetchTabStanding).toHaveBeenCalledWith('m1')
    expect(saveOrder).not.toHaveBeenCalled()
    expect(eventsOfType('tab.sale_refused_over_limit')[0][1]).toMatchObject({ balance: 15, limit: 30, would_be: 34.8 })
  })

  it('a failed read does not stop a sale that the cached row allows', async () => {
    fetchTabStanding.mockResolvedValue(null)
    renderTill({ activeMember: alice })
    await payTab()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(saveOrder).toHaveBeenCalledOnce()
  })

  it('on a database with no tab_limit column yet, only the block is checked', async () => {
    // What fetchTabStanding answers there: no limit, whatever the cached row says.
    fetchTabStanding.mockResolvedValue({ tab_blocked: false, tab_balance: 500, tab_limit: null })
    renderTill({ activeMember: alice })
    await payTab()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(saveOrder).toHaveBeenCalledOnce()
    expect(queuedTabTotal).not.toHaveBeenCalled()
  })

  it('counts tab sales this till has rung for the member and not yet sent', async () => {
    fetchTabStanding.mockResolvedValue({ tab_blocked: false, tab_balance: 5, tab_limit: 30 })
    queuedTabTotal.mockResolvedValue(10)
    renderTill({ activeMember: alice })
    logEvent.mockClear()
    await payTab()
    expect(queuedTabTotal).toHaveBeenCalledWith('m1')
    expect(saveOrder).not.toHaveBeenCalled()
    expect(eventsOfType('tab.sale_refused_over_limit')[0][1]).toMatchObject({ balance: 15, would_be: 34.8 })
  })

  it('two rounds rung offline add up: the second is refused', async () => {
    // A stand-in for the offline queue: saveOrder queues, queuedTabTotal reads it.
    const queue = []
    saveOrder.mockImplementation(async order => { queue.push(order); return 'offline' })
    queuedTabTotal.mockImplementation(async id => queue
      .filter(o => o.member_id === id && o.payment_method === 'tab')
      .reduce((sum, o) => sum + o.total_amount, 0))
    useSyncStore.setState({ isOnline: false })
    const offlineAlice = { ...alice, tab_balance: 0 }

    renderTill({ activeMember: offlineAlice })
    await payTab()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(queue).toHaveLength(1)
    expect(fetchTabStanding).not.toHaveBeenCalled()
    // A queued sale is counted from the queue, so the cache is not bumped as well.
    expect(bumpCachedTabBalance).not.toHaveBeenCalled()

    // Same member, same round again, still offline, from the same cached row.
    act(() => { useTillStore.setState({ orderItems: [guinness, lager], activeMember: offlineAlice }) })
    await payTab()
    expect(queue).toHaveLength(1)
    expect(useTillStore.getState().orderItems).toHaveLength(2)
    expect(hasToast("This would take Alice's tab to £39.60 — over their £30.00 limit. Take cash or card")).toBe(true)
  })

  it('adds a stored tab sale to the cached balance and to the sale just completed', async () => {
    fetchTabStanding.mockResolvedValue({ tab_blocked: false, tab_balance: 10.2, tab_limit: 30 })
    renderTill({ activeMember: alice })
    await payTab()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(bumpCachedTabBalance).toHaveBeenCalledWith('m1', 19.8)
    expect(useTillStore.getState().lastSale.member).toMatchObject({ id: 'm1', tab_balance: 30, tab_limit: 30 })
  })

  it('does not touch the cached balance for a card sale', async () => {
    renderTill({ activeMember: alice })
    await pay('Card')
    expect(bumpCachedTabBalance).not.toHaveBeenCalled()
    expect(useTillStore.getState().lastSale.member).toEqual(alice)
  })

  it('never limits cash or card, however far over the limit the tab is', async () => {
    renderTill({ activeMember: { ...alice, tab_balance: 400 } })
    logEvent.mockClear()
    await pay('Card')
    expect(saveOrder).toHaveBeenCalledOnce()
    expect(fetchTabStanding).not.toHaveBeenCalled()
    expect(eventsOfType('tab.sale_refused_over_limit')).toEqual([])
  })

  it('never limits one more and settle: paying a tab is not a tab sale', async () => {
    settleTab.mockResolvedValue(380)
    renderTill({ activeMember: { ...alice, tab_balance: 400 } })
    logEvent.mockClear()
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Settle And Pay' })[0]) })
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(settleTab).toHaveBeenCalledWith('m1', 20, 'card', 'staff-1')
    expect(saveOrder.mock.calls[0][0]).toMatchObject({ payment_method: 'card' })
    expect(fetchTabStanding).not.toHaveBeenCalled()
    expect(eventsOfType('tab.sale_refused_over_limit')).toEqual([])
  })

  it('re-reads a member who has a limit, so a tab paid down or a limit raised elsewhere does not leave Tab greyed out', async () => {
    findMemberByNumber.mockResolvedValueOnce({ ...alice, tab_balance: 2, tab_limit: 50 })
    renderTill({ activeMember: { ...alice, tab_balance: 28 } })
    await waitFor(() => expect(useTillStore.getState().activeMember).toMatchObject({ tab_balance: 2, tab_limit: 50 }))
    expect(findMemberByNumber).toHaveBeenCalledWith('M0001')
    // Quietly: nothing was blocked, so there is nothing to announce.
    expect(useToastStore.getState().toasts.some(t => t.message === "Alice's tab is no longer blocked")).toBe(false)
  })

  it('does not take a re-read that says the member is now blocked: the live check at Tab decides that', async () => {
    const onSale = { ...alice, tab_balance: 28 }
    findMemberByNumber.mockResolvedValueOnce({ ...alice, tab_balance: 28, tab_blocked: true })
    renderTill({ activeMember: onSale })
    await waitFor(() => expect(findMemberByNumber).toHaveBeenCalledWith('M0001'))
    await act(async () => {})
    expect(useTillStore.getState().activeMember).toBe(onSale)
  })

  it('does not re-read a member who has no limit and is not blocked', async () => {
    renderTill({ activeMember: { id: 'm1', name: 'Alice', membership_number: 'M0001', tab_balance: 5 } })
    await act(async () => {})
    expect(findMemberByNumber).not.toHaveBeenCalled()
  })
})
```

`findMemberByNumber` is already imported in this file (PR A's Task 13 Step 1 (b)) and its mock answers `null` unless a test says otherwise, so the other tests in this `describe`, whose `alice` has a `membership_number` and a limit, get a re-read that answers `null` and changes nothing.

(f) In `src/lib/tabs.test.js`, remove `isTabBlocked` from the import (it becomes `tabStanding, fetchTabAges, setTabBlocked, TAB_OVERDUE_DAYS, tabBlockAfterPayment,`) and delete the whole `describe('isTabBlocked', ...)` block:

```js
describe('isTabBlocked', () => {
  it('returns the live flag', async () => {
    supabase.__configure({ members: { data: { tab_blocked: true } } })
    expect(await isTabBlocked('m1')).toBe(true)
  })

  it('does not block the sale when the lookup fails', async () => {
    supabase.__configure({ members: { data: null, error: { message: 'offline' } } })
    expect(await isTabBlocked('m1')).toBe(false)
  })
})
```

(`fetchTabStanding`'s tests from Task 7 cover both of those cases.)

- [ ] **Step 2: Run them**

```bash
npm test -- --run src/pages/TillPage.test.jsx
```

Expected: FAIL. `TillPage.jsx` still calls `isTabBlocked`, which the mock no longer has, so every test that pays by Tab fails (`isTabBlocked is not a function` or `No "isTabBlocked" export is defined on the mock`), and the new refusal tests fail. "re-reads a member who has a limit..." and "does not take a re-read that says the member is now blocked..." fail too (`findMemberByNumber` is never called for a member who is not blocked, so `waitFor` times out).

- [ ] **Step 3: Imports in `TillPage.jsx`**

Replace (as PR A left it):

```jsx
import { fetchTabAges, isTabBlocked, tabBlockAfterPayment } from '../lib/tabs'
import { TAB_BLOCK_NOTICES } from '../lib/tabBlock'
```

with:

```jsx
import { fetchTabAges, fetchTabStanding, queuedTabTotal, bumpCachedTabBalance, tabBlockAfterPayment } from '../lib/tabs'
import { TAB_BLOCK_NOTICES } from '../lib/tabBlock'
import { hasTabLimit, tabAfterSale, wouldExceedTabLimit, overLimitMessage } from '../lib/tabLimit'
```

- [ ] **Step 4: The check**

In `handleCheckout`, replace this block (lines 167-181 before PR A; PR A did not change it):

```jsx
    // Blocked tabs take cash or card only. The member on the order may have
    // been looked up before another till blocked them, so re-check live.
    if (paymentMethod === 'tab' && currentMember) {
      const blocked = currentMember.tab_blocked || (isOnline && await isTabBlocked(currentMember.id))
      if (blocked) {
        useTillStore.setState({ activeMember: { ...currentMember, tab_blocked: true } })
        useToastStore.getState().addToast(`${currentMember.name}'s tab is blocked — take cash or card`, 'error')
        // Nothing is written to the database for a refused sale, so this is
        // the only record that someone tried to put drinks on a blocked tab.
        logEvent('tab.sale_refused_blocked', {
          member_id: currentMember.id, member_name: currentMember.name, total: Number(total.toFixed(2)),
        }, { severity: 1 })
        return
      }
    }
```

with:

```jsx
    // What the tab stood at before this sale, as best this till knows.
    let tabBefore = Number(currentMember?.tab_balance) || 0

    // TAB SALES ONLY. A blocked tab, or one this round would take over its
    // limit, takes cash or card instead. Paying a tab off never comes
    // through here as 'tab': "one more and settle" (handleSettleAndPay)
    // calls this with cash or card, and Settle / Undo do not call it at
    // all, so none of them can be blocked or limited.
    if (paymentMethod === 'tab' && currentMember) {
      // One fresh read right before the sale: the member may have been put
      // on the order before another till blocked them, took a payment or
      // rang another round. Offline there is nobody to ask, and a failed
      // read answers null; either way the row this till already has is
      // used instead, so a network blip neither stops the sale nor skips
      // the check.
      const fresh = !currentMember.tab_blocked && isOnline ? await fetchTabStanding(currentMember.id) : null
      const tab = fresh ?? currentMember

      if (currentMember.tab_blocked || tab.tab_blocked) {
        useTillStore.setState({ activeMember: { ...currentMember, tab_blocked: true } })
        useToastStore.getState().addToast(`${currentMember.name}'s tab is blocked — take cash or card`, 'error')
        // Nothing is written to the database for a refused sale, so this is
        // the only record that someone tried to put drinks on a blocked tab.
        logEvent('tab.sale_refused_blocked', {
          member_id: currentMember.id, member_name: currentMember.name, total: Number(total.toFixed(2)),
        }, { severity: 1 })
        return
      }

      if (hasTabLimit(tab.tab_limit)) {
        // Rounds this till has rung and not yet sent are in no balance the
        // server has given us, so they are added on. Landing exactly on
        // the limit is allowed.
        const owed = tabAfterSale(tab.tab_balance, await queuedTabTotal(currentMember.id))
        if (wouldExceedTabLimit(owed, total, tab.tab_limit)) {
          const wouldBe = tabAfterSale(owed, total)
          useTillStore.setState({
            activeMember: { ...currentMember, tab_balance: tab.tab_balance, tab_limit: tab.tab_limit },
          })
          useToastStore.getState().addToast(overLimitMessage(currentMember.name, wouldBe, tab.tab_limit), 'error')
          // As for a blocked tab: the only record that this was tried.
          logEvent('tab.sale_refused_over_limit', {
            member_id: currentMember.id, member_name: currentMember.name, total: Number(total.toFixed(2)),
            balance: owed, limit: Number(tab.tab_limit), would_be: wouldBe,
          }, { severity: 1 })
          return
        }
      }
      tabBefore = Number(tab.tab_balance) || 0
    }
```

- [ ] **Step 5: Bump the cache after a stored tab sale**

Still in `handleCheckout`, find:

```jsx
    const saved = await saveOrder(order, items, isOnline)
    if (saved === 'fallback') {
      useToastStore.getState().addToast('Saved offline — will sync', 'error')
    } else if (saved === 'failed') {
      useToastStore.getState().addToast('Order save failed — check sync', 'error')
    }
```

and add directly after it:

```jsx

    // A tab sale the server has stored is added to this till's cached copy
    // of the member, so the next round is checked against a balance that
    // includes this one even if the till goes offline in between. A sale
    // that went to the offline queue is NOT added here: the limit check
    // counts the queue itself (queuedTabTotal), and both would count it twice.
    const tabSaleStored = paymentMethod === 'tab' && !!currentMember && saved === 'online'
    if (tabSaleStored) await bumpCachedTabBalance(currentMember.id, total)
```

Then find:

```jsx
    // Kept for the "Sale complete" note and the "Same again" button.
    useTillStore.getState().setLastSale({ items: currentItems, member: currentMember, total, paymentMethod, tabSettled })
```

and replace it with:

```jsx
    // Kept for the "Sale complete" note and the "Same again" button. After
    // a stored tab sale the member is remembered with the round on their
    // balance, so "Same again" is checked against the right figure.
    const memberAfter = tabSaleStored
      ? { ...currentMember, tab_balance: tabAfterSale(tabBefore, total) }
      : currentMember
    useTillStore.getState().setLastSale({ items: currentItems, member: memberAfter, total, paymentMethod, tabSettled })
```

The `useCallback` dependency list at the end of `handleCheckout` (`[isOnline, clearOrder]`) is unchanged.

- [ ] **Step 5b: Re-read a member who has a limit**

In the effect PR A added (find it by its comment, which begins `// A block can now lift without this till doing it`), replace:

```jsx
    const member = useTillStore.getState().activeMember
    if (!member?.tab_blocked || !member.membership_number || !isOnline) return
    let cancelled = false
    findMemberByNumber(member.membership_number)
      .then(fresh => {
        if (cancelled || !fresh || fresh.tab_blocked) return
        // Ignore a late answer for a member who has since been cleared.
        if (useTillStore.getState().activeMember?.id !== fresh.id) return
        useTillStore.setState({ activeMember: fresh })
        useToastStore.getState().addToast(`${fresh.name}'s tab is no longer blocked`, 'success')
      })
```

with:

```jsx
    const member = useTillStore.getState().activeMember
    const wasBlocked = !!member?.tab_blocked
    // Also re-read a member who has a tab limit: the order panel greys Tab
    // out from this snapshot, and the balance or the limit may have changed
    // elsewhere (paid down on the Tabs page, limit raised on Members).
    if (!member || !(wasBlocked || hasTabLimit(member.tab_limit)) || !member.membership_number || !isOnline) return
    let cancelled = false
    findMemberByNumber(member.membership_number)
      .then(fresh => {
        if (cancelled || !fresh) return
        // Ignore a late answer for a member who has since been cleared.
        if (useTillStore.getState().activeMember?.id !== fresh.id) return
        if (wasBlocked) {
          if (fresh.tab_blocked) return
          useTillStore.setState({ activeMember: fresh })
          useToastStore.getState().addToast(`${fresh.name}'s tab is no longer blocked`, 'success')
          return
        }
        // Limited, not blocked: take the fresh balance and limit quietly. A
        // block set elsewhere is still left to handleCheckout's live check.
        if (!fresh.tab_blocked) useTillStore.setState({ activeMember: fresh })
      })
```

The rest of the effect (`.catch`, the cleanup, the `[activeMemberId, isOnline]` dependency list and its comment) is unchanged. `hasTabLimit` was imported in Step 3. PR A's three tests in `describe('TillPage — a block that lifted somewhere else')` still pass unchanged: a blocked member is handled exactly as before, and a member who is neither blocked nor limited is still not asked about.

The effect runs when the member on the sale changes, when the Till page is opened and when the till comes back online. It does **not** run while staff stay on the Till page with the same member on the sale; for that, **Remove** and putting the member back does it (the staff guide says so, Task 14).

- [ ] **Step 6: Remove `isTabBlocked`**

In `src/lib/tabs.js`, delete the function and its comment (lines 106-121 before PR A):

```js
// Fresh check right before a tab sale: the member on the order may have
// been looked up before another till blocked them. Never throws and never
// blocks on a failed lookup — a network blip must not stop a sale.
export async function isTabBlocked(member_id) {
  try {
    const { data, error } = await supabase
      .from('members')
      .select('tab_blocked')
      .eq('id', member_id)
      .single()
    if (error) return false
    return !!data?.tab_blocked
  } catch {
    return false
  }
}
```

PR A left the name in two comments, and both stop being true now that the read before a tab sale is `fetchTabStanding`. Fix them in the same step.

In `src/lib/tabs.js`, inside PR A's comment above `tabBlockAfterPayment`, replace:

```js
// (NetworkFirst, vite.config.js), and isTabBlocked above asks for
// 'tab_blocked' alone before every tab sale. Asking the identical question
// here could be answered, on a slow connection, with "blocked" cached from
// before the payment. A different column list is a different URL.
```

with:

```js
// (NetworkFirst, vite.config.js), and fetchTabStanding above reads the
// same member before every tab sale. Asking the identical question here
// could be answered, on a slow connection, with "blocked" cached from
// before the payment. fetchTabStanding never asks for exactly this column
// list ('tab_blocked, tab_balance, tab_limit', or 'tab_balance,
// tab_blocked' on an old database), so this is always a different URL.
```

In `src/lib/tabs.test.js`, in PR A's test "says the block lifted when the database no longer has the tab blocked", replace:

```js
    // NOT the bare 'tab_blocked' isTabBlocked asks for: the service worker
```

with:

```js
    // NOT a column list fetchTabStanding asks for before a tab sale: the service worker
```

Confirm nothing uses or mentions it any more:

```bash
grep -rn "isTabBlocked" src member-app/src
```

Expected: no output.

- [ ] **Step 7: Run them**

```bash
npm test -- --run src/pages/TillPage.test.jsx src/lib/tabs.test.js
```

Expected: all pass, including every existing `TillPage` test ("refuses the tab sale, saves nothing, and logs the attempt" still passes unchanged: a member already known to be blocked is refused before any read).

- [ ] **Step 8: Commit**

```bash
git add src/pages/TillPage.jsx src/pages/TillPage.test.jsx src/lib/tabs.js src/lib/tabs.test.js
git commit -m "$(cat <<'EOF'
feat: the till refuses a tab sale that would go over the member's limit

One fresh read of block, balance and limit before a tab sale, falling
back to the cached member row; unsent tab sales on this till are counted.
Cash, card, settling and one more and settle are never limited.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 9: The order panel greys out Tab when the round would go over

**Files:**
- Modify: `src/components/till/OrderPanel.jsx` (import after line 8; lines 72-82, 273-286, 443, 465; not touched by PR A)
- Test: `src/components/till/OrderPanel.test.jsx` (`describe('OrderPanel tab standing', ...)`, lines 226-253)

This is the early warning, from the member row already on the order: no request, so it works offline. It does not count this till's unsent sales and it can be a round behind another till. `handleCheckout` (Task 8) is the authority; this only saves staff a wasted tap in the ordinary case.

- [ ] **Step 1: Write the failing tests**

In `src/components/till/OrderPanel.test.jsx`, inside `describe('OrderPanel tab standing', ...)`, after the test "warns when the tab is overdue but still allows it", add (the order here is one Guinness at £5.50 and Alice owes £20.00):

```jsx
  it('disables Tab and says why when the round would take the tab over its limit', () => {
    useTillStore.setState({ activeMember: { ...member, tab_limit: 25 } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Tab' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Card' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Cash' })).toBeEnabled()
    expect(screen.getByText('Over tab limit — take cash or card')).toBeInTheDocument()
  })

  it('allows a round that lands exactly on the limit', () => {
    useTillStore.setState({ activeMember: { ...member, tab_limit: 25.5 } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Tab' })).toBeEnabled()
    expect(screen.queryByText('Over tab limit — take cash or card')).not.toBeInTheDocument()
  })

  it('shows the limit beside the tab balance', () => {
    useTillStore.setState({ activeMember: { ...member, tab_limit: 50 } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByText('of £50.00 limit')).toBeInTheDocument()
  })

  it('shows the limit even when nothing is owed yet', () => {
    useTillStore.setState({ activeMember: { ...member, tab_balance: 0, tab_limit: 30 } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByText('of £30.00 limit')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tab' })).toBeEnabled()
  })

  it('says nothing about a limit for a member who has none', () => {
    useTillStore.setState({ activeMember: { ...member, tab_limit: null } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.queryByText(/of £.* limit/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Tab' })).toBeEnabled()
  })

  it('does not warn about the limit before anything is on the order', () => {
    useTillStore.setState({ orderItems: [], activeMember: { ...member, tab_balance: 40, tab_limit: 30 } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.queryByText('Over tab limit — take cash or card')).not.toBeInTheDocument()
  })

  it('a blocked tab is worded as blocked, not as over its limit', () => {
    useTillStore.setState({ activeMember: { ...member, tab_blocked: true, tab_limit: 5 } })
    render(<OrderPanel onCheckout={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Tab' })).toBeDisabled()
    expect(screen.getByText('Take cash or card for this sale')).toBeInTheDocument()
    expect(screen.queryByText('Over tab limit — take cash or card')).not.toBeInTheDocument()
  })
```

- [ ] **Step 2: Run them**

```bash
npm test -- --run src/components/till/OrderPanel.test.jsx
```

Expected: 3 of the 7 new tests fail: "disables Tab and says why..." (the Tab button is not disabled) and the two "shows the limit" tests (`Unable to find an element with the text: of £50.00 limit` / `of £30.00 limit`). "allows a round that lands exactly on the limit", "says nothing about a limit", "does not warn ... before anything is on the order" and "a blocked tab is worded as blocked" pass already. Every existing test passes.

- [ ] **Step 3: Import the helpers**

In `src/components/till/OrderPanel.jsx`, after line 8 (`import BlurredAmount from '../ui/BlurredAmount'`) add:

```jsx
import { hasTabLimit, wouldExceedTabLimit, OVER_LIMIT_HINT } from '../../lib/tabLimit'
```

- [ ] **Step 4: Work out whether this round is over**

Replace lines 72-73:

```jsx
  const tabBlocked = !!activeMember?.tab_blocked
  const hasItems = orderItems.length > 0
```

with:

```jsx
  const tabBlocked = !!activeMember?.tab_blocked
  const hasItems = orderItems.length > 0
  // A limit Admin or Nikki has put on this member's tab (null = none).
  // Judged here from the member row already on the order, so it is instant
  // and works offline; the check that decides is in TillPage.handleCheckout,
  // which also asks the server and counts sales this till has not sent yet.
  const tabLimit = activeMember?.tab_limit
  const overLimit = !tabBlocked && hasItems && wouldExceedTabLimit(activeMember?.tab_balance, total, tabLimit)
```

Replace the `hint` (lines 79-82):

```jsx
  const hint = tabBlocked ? 'Take cash or card for this sale'
    : !activeMember ? 'Add a member to use Tab'
    : canSettle && !isOnline ? 'Settling a tab needs the till online'
    : ''
```

with:

```jsx
  const hint = tabBlocked ? 'Take cash or card for this sale'
    : overLimit ? OVER_LIMIT_HINT
    : !activeMember ? 'Add a member to use Tab'
    : canSettle && !isOnline ? 'Settling a tab needs the till online'
    : ''
```

- [ ] **Step 5: Show the limit beside the balance**

Replace lines 273-286:

```jsx
              {Number(activeMember.tab_balance) > 0 && (
                <div className="text-blue-300 text-sm mt-0.5 flex items-center gap-1">
                  <span>Tab:</span>
                  {/* Capture phase: BlurredAmount stops the click from bubbling. */}
                  <span
                    className="contents"
                    onClickCapture={() => logEvent('tab.amount_revealed', { member_id: activeMember.id })}
                  >
                    <BlurredAmount className="text-blue-300">
                      £{Number(activeMember.tab_balance).toFixed(2)}
                    </BlurredAmount>
                  </span>
                </div>
              )}
```

with:

```jsx
              {(Number(activeMember.tab_balance) > 0 || hasTabLimit(tabLimit)) && (
                <div className="text-blue-300 text-sm mt-0.5 flex items-center gap-1">
                  <span>Tab:</span>
                  {/* Capture phase: BlurredAmount stops the click from bubbling. */}
                  <span
                    className="contents"
                    onClickCapture={() => logEvent('tab.amount_revealed', { member_id: activeMember.id })}
                  >
                    <BlurredAmount className="text-blue-300">
                      £{Number(activeMember.tab_balance || 0).toFixed(2)}
                    </BlurredAmount>
                  </span>
                  {/* The limit is not hidden: it is a house rule, not what someone owes. */}
                  {hasTabLimit(tabLimit) && <span>{`of £${Number(tabLimit).toFixed(2)} limit`}</span>}
                </div>
              )}
```

- [ ] **Step 6: Disable Tab and colour the hint**

Replace line 443:

```jsx
              disabled={paying || !hasItems || (needsMember && (!activeMember || tabBlocked))}
```

with:

```jsx
              disabled={paying || !hasItems || (needsMember && (!activeMember || tabBlocked || overLimit))}
```

Replace line 465:

```jsx
          <p className={`text-sm font-semibold text-center min-h-[20px] ${tabBlocked ? 'text-red-300' : 'text-slate-400'}`}>
```

with:

```jsx
          <p className={`text-sm font-semibold text-center min-h-[20px] ${tabBlocked || overLimit ? 'text-red-300' : 'text-slate-400'}`}>
```

"One more & settle tab" is untouched: it stays available over the limit, because it pays the tab.

- [ ] **Step 7: Run them**

```bash
npm test -- --run src/components/till/OrderPanel.test.jsx
```

Expected: all pass.

- [ ] **Step 8: Commit**

```bash
git add src/components/till/OrderPanel.jsx src/components/till/OrderPanel.test.jsx
git commit -m "$(cat <<'EOF'
feat: order panel shows the tab limit and greys out Tab when a round would pass it

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 10: Set, change and remove a limit on the member profile

**Files:**
- Create: `src/components/members/TabLimitEditor.jsx`
- Modify: `src/components/members/MemberProfile.jsx` (imports at lines 4-13; state after line 38; the grid cell after "Tab Balance", lines 192-213, moved by PR A; `AdjustTabModal` usage, lines 324-333; the refused-unblock toast, line 50 before PR A)
- Modify: `src/pages/TabsPage.jsx` (the refused-unblock toast, line 136 before PR A)
- Test: `src/components/members/MemberProfile.test.jsx`, `src/pages/TabsPage.test.jsx` (the test "shows who may unblock when the database refuses", line 521 before PR A)

Who sees what:

| Signed-in staff | Member has no limit | Member has a limit |
|---|---|---|
| Admin or Nikki (`useCanUnblockTabs` is true) | "Tab Limit: No limit" and **Set limit** | the amount, **Change limit**, **Remove limit** |
| Anyone else | nothing | the amount only (so they can see why Tab was refused) |

The buttons only decide what is shown. The database decides who may (Task 2): a refusal comes back as code `42501` and is shown as a toast.

The only people who can ever see that toast are Admin and Nikki themselves: the buttons are shown from `members.can_unblock_tabs` alone (`useCanUnblockTabs`, `src/hooks/useCanUnblockTabs.js` lines 6-13, reads the flag, not the session), so a refusal means their staff session on this till is missing, over 24 hours old (`session_max_hours`, `20261123120000_audit_log.sql` lines 78 and 481) or `claimed`. "Only Admin or Nikki can set a tab limit" on its own gives Nikki nothing to do, so the toast ends "— if that is you, sign out and sign in again with your PIN". Task 4 makes the same refusal newly possible for **Unblock Tab**, so Step 4b gives the two existing unblock toasts the same ending.

- [ ] **Step 1: Write the failing tests**

In `src/components/members/MemberProfile.test.jsx`:

(a) Replace the `../../lib/tabs` mock (lines 10-14):

```js
vi.mock('../../lib/tabs', () => ({
  adjustTabBalance: mockAdjustTabBalance,
  setTabBlocked: vi.fn(),
  canUnblockTabs: vi.fn().mockResolvedValue(false),
}))
```

with:

```js
vi.mock('../../lib/tabs', () => ({
  adjustTabBalance: mockAdjustTabBalance,
  setTabBlocked: vi.fn(),
  setTabLimit: vi.fn(),
  canUnblockTabs: vi.fn().mockResolvedValue(false),
}))
import { canUnblockTabs, setTabLimit } from '../../lib/tabs'
import { useToastStore } from '../../hooks/useToast'
```

(b) At the end of the file, add:

```jsx
describe('MemberProfile — tab limit', () => {
  const withLimit = { ...EMPTY_TAB_MEMBER, tab_limit: 50 }

  beforeEach(() => {
    vi.clearAllMocks()
    canUnblockTabs.mockResolvedValue(false)
    setTabLimit.mockResolvedValue(undefined)
    useToastStore.setState({ toasts: [] })
  })

  it('shows nothing about limits to ordinary staff when the member has none', () => {
    renderProfile()
    expect(screen.queryByText('Tab Limit')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Set limit' })).not.toBeInTheDocument()
  })

  it('shows an existing limit to ordinary staff, without the buttons', () => {
    renderProfile(withLimit)
    expect(screen.getByText('Tab Limit')).toBeInTheDocument()
    expect(screen.getByText('£50.00')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Change limit' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove limit' })).not.toBeInTheDocument()
  })

  it('offers Set limit to Admin and Nikki', async () => {
    canUnblockTabs.mockResolvedValue(true)
    renderProfile()
    expect(await screen.findByRole('button', { name: 'Set limit' })).toBeInTheDocument()
    expect(screen.getByText('No limit')).toBeInTheDocument()
    expect(canUnblockTabs).toHaveBeenCalledWith('staff-1')
  })

  it('sets a limit', async () => {
    canUnblockTabs.mockResolvedValue(true)
    const { onSettleTab } = renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: 'Set limit' }))
    fireEvent.change(screen.getByLabelText('New tab limit (£)'), { target: { value: '50' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }))
    await waitFor(() => expect(onSettleTab).toHaveBeenCalled())
    expect(setTabLimit).toHaveBeenCalledWith('mem-1', 50)
    expect(screen.getByText('£50.00')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Change limit' })).toBeInTheDocument()
  })

  it('changes a limit, starting from the current one', async () => {
    canUnblockTabs.mockResolvedValue(true)
    renderProfile(withLimit)
    fireEvent.click(await screen.findByRole('button', { name: 'Change limit' }))
    const input = screen.getByLabelText('New tab limit (£)')
    expect(input).toHaveValue(50)
    fireEvent.change(input, { target: { value: '75.5' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }))
    await waitFor(() => expect(setTabLimit).toHaveBeenCalledWith('mem-1', 75.5))
    expect(await screen.findByText('£75.50')).toBeInTheDocument()
  })

  it('removes a limit', async () => {
    canUnblockTabs.mockResolvedValue(true)
    const { onSettleTab } = renderProfile(withLimit)
    fireEvent.click(await screen.findByRole('button', { name: 'Remove limit' }))
    await waitFor(() => expect(onSettleTab).toHaveBeenCalled())
    expect(setTabLimit).toHaveBeenCalledWith('mem-1', null)
    expect(screen.getByText('No limit')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Set limit' })).toBeInTheDocument()
  })

  it('accepts zero as a limit (nothing may go on the tab)', async () => {
    canUnblockTabs.mockResolvedValue(true)
    renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: 'Set limit' }))
    fireEvent.change(screen.getByLabelText('New tab limit (£)'), { target: { value: '0' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }))
    await waitFor(() => expect(setTabLimit).toHaveBeenCalledWith('mem-1', 0))
  })

  it('will not save an empty or negative limit', async () => {
    canUnblockTabs.mockResolvedValue(true)
    renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: 'Set limit' }))
    const input = screen.getByLabelText('New tab limit (£)')
    fireEvent.submit(input.closest('form'))
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a limit in pounds, for example 50')
    fireEvent.change(input, { target: { value: '-5' } })
    fireEvent.submit(input.closest('form'))
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a limit in pounds, for example 50')
    expect(setTabLimit).not.toHaveBeenCalled()
  })

  it('says who can when the database refuses', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    canUnblockTabs.mockResolvedValue(true)
    setTabLimit.mockRejectedValue({ code: '42501', message: 'Only Admin or Nikki can set a tab limit' })
    const { onSettleTab } = renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: 'Set limit' }))
    fireEvent.change(screen.getByLabelText('New tab limit (£)'), { target: { value: '50' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }))
    await waitFor(() => expect(useToastStore.getState().toasts.map(t => t.message))
      .toContain('Only Admin or Nikki can set a tab limit — if that is you, sign out and sign in again with your PIN'))
    expect(onSettleTab).not.toHaveBeenCalled()
    expect(screen.getByText('No limit')).toBeInTheDocument()
    consoleError.mockRestore()
  })

  it('says to try again on any other failure', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    canUnblockTabs.mockResolvedValue(true)
    setTabLimit.mockRejectedValue(new Error('network'))
    renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: 'Set limit' }))
    fireEvent.change(screen.getByLabelText('New tab limit (£)'), { target: { value: '50' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save limit' }))
    await waitFor(() => expect(useToastStore.getState().toasts.map(t => t.message))
      .toContain('Could not save the tab limit — try again'))
    consoleError.mockRestore()
  })
})
```

- [ ] **Step 2: Run them**

```bash
npm test -- --run src/components/members/MemberProfile.test.jsx
```

Expected: the first new test passes (nothing is shown yet either way); the other nine fail (`Unable to find an element with the text: Tab Limit`, `Unable to find role="button" and name "Set limit"`). Every existing test passes.

- [ ] **Step 3: Write `TabLimitEditor`**

Create `src/components/members/TabLimitEditor.jsx`:

```jsx
import { useState, useId } from 'react'
import { setTabLimit } from '../../lib/tabs'
import { hasTabLimit } from '../../lib/tabLimit'
import { useToastStore } from '../../hooks/useToast'

const LIMIT_HELP = 'Enter a limit in pounds, for example 50'

/**
 * A member's tab limit, with Set / Change / Remove for staff who may.
 * Props:
 *   member   — member object (id is used)
 *   limit    — the current limit in pounds, or null for none
 *   canEdit  — show the buttons (Admin and Nikki). Only decides what is
 *              shown: the set_tab_limit RPC enforces who may.
 *   onSaved  — called with the new limit (a number, or null when removed)
 */
export default function TabLimitEditor({ member, limit, canEdit, onSaved }) {
  const inputId = useId()
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(null)
  const limited = hasTabLimit(limit)

  function startEditing() {
    setValue(limited ? String(Number(limit)) : '')
    setError(null)
    setEditing(true)
  }

  async function save(next) {
    setSaving(true)
    setError(null)
    try {
      await setTabLimit(member.id, next)
      setEditing(false)
      onSaved(next)
    } catch (err) {
      console.error('Failed to save tab limit:', err)
      useToastStore.getState().addToast(
        err?.code === '42501'
          ? 'Only Admin or Nikki can set a tab limit — if that is you, sign out and sign in again with your PIN'
          : 'Could not save the tab limit — try again',
        'error'
      )
    } finally {
      setSaving(false)
    }
  }

  function handleSubmit(e) {
    e.preventDefault()
    const pounds = Number(value)
    if (String(value).trim() === '' || !Number.isFinite(pounds) || pounds < 0) {
      setError(LIMIT_HELP)
      return
    }
    save(Math.round(pounds * 100) / 100)
  }

  return (
    <div className="flex flex-col gap-2">
      <p className={limited ? 'text-white font-bold' : 'text-slate-400'}>
        {limited ? `£${Number(limit).toFixed(2)}` : 'No limit'}
      </p>

      {canEdit && !editing && (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={startEditing} disabled={saving} className="ui-btn ui-btn-secondary">
            {limited ? 'Change limit' : 'Set limit'}
          </button>
          {limited && (
            <button type="button" onClick={() => save(null)} disabled={saving} className="ui-btn ui-btn-ghost">
              Remove limit
            </button>
          )}
        </div>
      )}

      {canEdit && editing && (
        <form onSubmit={handleSubmit} className="flex flex-col gap-2">
          <label htmlFor={inputId} className="ui-label">New tab limit (£)</label>
          <input
            id={inputId}
            type="number"
            min="0"
            step="0.01"
            inputMode="decimal"
            value={value}
            onChange={e => setValue(e.target.value)}
            placeholder="e.g. 50"
            className="ui-input"
            autoFocus
          />
          {error && <p role="alert" className="ui-banner ui-banner-bad">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={saving} className="ui-btn ui-btn-primary">
              {saving ? 'Saving…' : 'Save limit'}
            </button>
            <button type="button" onClick={() => setEditing(false)} disabled={saving} className="ui-btn ui-btn-ghost">
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
```

- [ ] **Step 4: Use it in `MemberProfile`**

In `src/components/members/MemberProfile.jsx`:

(a) After the line `import AdjustTabModal from './AdjustTabModal'` add:

```jsx
import TabLimitEditor from './TabLimitEditor'
import { hasTabLimit } from '../../lib/tabLimit'
```

(b) Replace line 38:

```jsx
  useEffect(() => { setTabBlockedState(!!member.tab_blocked) }, [member.id, member.tab_blocked])
```

with:

```jsx
  useEffect(() => { setTabBlockedState(!!member.tab_blocked) }, [member.id, member.tab_blocked])

  // This screen's own copy of the limit, so a change shows at once (the
  // parent refreshes its list afterwards through onSettleTab).
  const [tabLimit, setTabLimitState] = useState(member.tab_limit ?? null)
  useEffect(() => { setTabLimitState(member.tab_limit ?? null) }, [member.id, member.tab_limit])
```

(c) Find the end of the "Tab Balance" cell and of the details grid (the three lines directly above the `{/* Favourite drinks */}` comment):

```jsx
              )}
            </div>
          </div>

          {/* Favourite drinks */}
```

and replace them with:

```jsx
              )}
            </div>

            {/* An existing limit is shown to all staff, so they can see why
                Tab was refused. Setting one is for Admin and Nikki. */}
            {(canUnblock || hasTabLimit(tabLimit)) && (
              <div>
                <p className={fieldLabel}>Tab Limit</p>
                <TabLimitEditor
                  member={member}
                  limit={tabLimit}
                  canEdit={canUnblock}
                  onSaved={next => {
                    setTabLimitState(next)
                    onSettleTab()
                  }}
                />
              </div>
            )}
          </div>

          {/* Favourite drinks */}
```

(d) Give the Adjust Tab screen what this screen knows (Task 12 uses it). Replace:

```jsx
        <AdjustTabModal
          member={member}
```

with:

```jsx
        <AdjustTabModal
          member={{ ...member, tab_blocked: tabBlocked, tab_limit: tabLimit }}
```

- [ ] **Step 4b: The refused-unblock toasts say what to do**

First see where the old wording is asserted:

```bash
grep -rn "Only Admin or Nikki can unblock a tab" src
```

Expected: four lines. `src/components/members/MemberProfile.jsx` and `src/pages/TabsPage.jsx` (the two toasts), `src/pages/TabsPage.test.jsx` (the one assertion changed below) and `src/lib/tabs.test.js` (a mocked **database** error message: leave it, the database's wording is unchanged). If a fifth line appears in a test, give it the new wording too.

In `src/pages/TabsPage.test.jsx`, in the test "shows who may unblock when the database refuses", replace:

```jsx
      expect(useToastStore.getState().toasts.some(t => t.message === 'Only Admin or Nikki can unblock a tab')).toBe(true)
```

with:

```jsx
      expect(useToastStore.getState().toasts.some(t => t.message === 'Only Admin or Nikki can unblock a tab — if that is you, sign out and sign in again with your PIN')).toBe(true)
```

Run it and watch it fail:

```bash
npm test -- --run src/pages/TabsPage.test.jsx
```

Expected: FAIL, "shows who may unblock when the database refuses" only.

Then, in **both** `src/components/members/MemberProfile.jsx` (`handleToggleBlock`) and `src/pages/TabsPage.jsx` (the block/unblock handler), replace the same line:

```jsx
        err?.code === '42501' ? 'Only Admin or Nikki can unblock a tab' : 'Could not update the tab block — try again',
```

with:

```jsx
        err?.code === '42501'
          ? 'Only Admin or Nikki can unblock a tab — if that is you, sign out and sign in again with your PIN'
          : 'Could not update the tab block — try again',
```

(The line "Only Admin or Nikki can unblock" that the Tabs page shows staff who have no Unblock button is a different string and is not changed.)

- [ ] **Step 5: Run them**

```bash
npm test -- --run src/components/members/MemberProfile.test.jsx src/pages/TabsPage.test.jsx
```

Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add src/components/members/TabLimitEditor.jsx src/components/members/MemberProfile.jsx src/components/members/MemberProfile.test.jsx src/pages/TabsPage.jsx src/pages/TabsPage.test.jsx
git commit -m "$(cat <<'EOF'
feat: Admin and Nikki set, change and remove a tab limit on the member profile

A refused limit or unblock now tells Admin or Nikki to sign in again.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 11: Tabs page tags — "Limit £X" and "Over limit"

**Files:**
- Modify: `src/pages/TabsPage.jsx` (imports; the tag block, lines 289-304 before PR A, moved and edited by PR A)
- Test: `src/pages/TabsPage.test.jsx`

`fetchOpenTabs` already returns `tab_limit`: it selects through `selectMembers`, which uses `MEMBER_COLUMNS` (Task 5). No query changes.

"Over limit" is where anything that slipped past the till check shows up (two tills in the same second, an offline round, an amount added by hand).

- [ ] **Step 1: Write the failing tests**

At the end of `src/pages/TabsPage.test.jsx`, add:

```jsx
describe('TabsPage — tab limits', () => {
  it('shows each limit, and flags only the tab that is over its limit', async () => {
    fetchOpenTabs.mockResolvedValue([
      { id: 'm1', name: 'Alice', tab_balance: 25, membership_number: 'M0001', tab_limit: 20 },
      { id: 'm2', name: 'Bob', tab_balance: 20, membership_number: 'M0002', tab_limit: 20 },
      { id: 'm3', name: 'Cara', tab_balance: 5, membership_number: 'M0003', tab_limit: null },
    ])
    render(<TabsPage />)
    await waitFor(() => screen.getByText('Alice'))
    expect(screen.getAllByText('Limit £20.00')).toHaveLength(2)
    // Bob is exactly on his limit: not over it.
    expect(screen.getAllByText('Over limit')).toHaveLength(1)
  })

  it('shows no limit tags when nobody has a limit', async () => {
    render(<TabsPage />)
    await waitFor(() => screen.getByText('Alice'))
    expect(screen.queryByText(/^Limit £/)).not.toBeInTheDocument()
    expect(screen.queryByText('Over limit')).not.toBeInTheDocument()
  })
})
```

- [ ] **Step 2: Run them**

```bash
npm test -- --run src/pages/TabsPage.test.jsx
```

Expected: the first new test fails (`Unable to find an element with the text: Limit £20.00`); the second passes already.

- [ ] **Step 3: Add the tags**

In `src/pages/TabsPage.jsx`, after the import PR A added (`import { autoBlockLabel } from '../lib/tabBlock'`) add:

```jsx
import { hasTabLimit, isOverTabLimit } from '../lib/tabLimit'
```

(`AlertTriangle` is already imported on line 3.)

Replace the line that opens the tag block:

```jsx
                        {(member.overdue || member.tab_blocked) && (
```

with:

```jsx
                        {(member.overdue || member.tab_blocked || hasTabLimit(member.tab_limit)) && (
```

Then, inside that block, find the blocked tag as PR A left it:

```jsx
                            {member.tab_blocked && (
                              <span className="ui-tag ui-tag-bad">
                                <Lock size={14} aria-hidden="true" />
                                {autoBlockLabel(member) ?? (owes(member) ? 'Tab blocked' : 'Blocked — paid in full')}
                              </span>
                            )}
```

and add directly after it:

```jsx
                            {hasTabLimit(member.tab_limit) && (
                              <span className="ui-tag ui-tag-neutral">
                                {`Limit £${Number(member.tab_limit).toFixed(2)}`}
                              </span>
                            )}
                            {isOverTabLimit(member.tab_balance, member.tab_limit) && (
                              <span className="ui-tag ui-tag-bad">
                                <AlertTriangle size={14} aria-hidden="true" />
                                Over limit
                              </span>
                            )}
```

- [ ] **Step 4: Run them**

```bash
npm test -- --run src/pages/TabsPage.test.jsx
```

Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/pages/TabsPage.jsx src/pages/TabsPage.test.jsx
git commit -m "$(cat <<'EOF'
feat: Tabs page shows each tab's limit and flags tabs over it

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 12: Adjust Tab warns, and tells the log, when adding to a blocked or over-limit tab

**Files:**
- Modify: `src/components/members/AdjustTabModal.jsx` (whole file is 147 lines; not touched by PR A)
- Create: `src/components/members/AdjustTabModal.test.jsx`

Adding to a tab by hand stays possible on a blocked tab and past a limit: it is how a mistake is corrected, and `adjust_tab_balance` is not changed. What changes is that staff are told, and that it leaves a severity-2 till event (`tab.added_despite_restriction`), which the Log shows to Nikki as needing a look.

The modal is opened from two places. `TabsPage` passes the row from `fetchOpenTabs`, which has `tab_blocked` and `tab_limit`. `MemberProfile` passes its own up-to-date copies (Task 10, Step 4d).

- [ ] **Step 1: Write the failing tests**

Create `src/components/members/AdjustTabModal.test.jsx`:

```jsx
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import AdjustTabModal from './AdjustTabModal'

vi.mock('../../lib/tabs', () => ({ adjustTabBalance: vi.fn() }))
vi.mock('../../lib/audit/log', () => ({ logEvent: vi.fn() }))
vi.mock('../../stores/sessionStore', () => ({
  useSessionStore: () => ({ activeStaff: { id: 'staff-1' } }),
}))

import { adjustTabBalance } from '../../lib/tabs'
import { logEvent } from '../../lib/audit/log'

const alice = { id: 'm1', name: 'Alice', tab_balance: 18, tab_blocked: false, tab_limit: null }

function renderModal(member) {
  const onAdjusted = vi.fn()
  render(<AdjustTabModal member={member} onClose={vi.fn()} onAdjusted={onAdjusted} />)
  return { onAdjusted }
}

const chooseAdd = () => fireEvent.click(screen.getByRole('button', { name: 'Add (+)' }))

function apply(amount, reason = 'Missed round') {
  fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: amount } })
  fireEvent.change(screen.getByLabelText(/reason/i), { target: { value: reason } })
  fireEvent.submit(screen.getByLabelText(/amount/i).closest('form'))
}

beforeEach(() => {
  vi.clearAllMocks()
  adjustTabBalance.mockResolvedValue(undefined)
})

describe('AdjustTabModal — adding to a restricted tab', () => {
  it('an ordinary add has no warning and no extra log entry', async () => {
    const { onAdjusted } = renderModal(alice)
    chooseAdd()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    apply('5')
    await waitFor(() => expect(onAdjusted).toHaveBeenCalledWith(5))
    expect(adjustTabBalance).toHaveBeenCalledWith('m1', 5, 'Missed round', 'staff-1')
    expect(logEvent).not.toHaveBeenCalled()
  })

  it('warns before adding to a blocked tab, still allows it, and logs it for Nikki', async () => {
    const { onAdjusted } = renderModal({ ...alice, tab_blocked: true })
    chooseAdd()
    expect(screen.getByRole('status')).toHaveTextContent("Alice's tab is blocked")
    apply('5')
    await waitFor(() => expect(onAdjusted).toHaveBeenCalledWith(5))
    expect(logEvent.mock.calls).toEqual([
      ['tab.added_despite_restriction', {
        member_id: 'm1', member_name: 'Alice', amount: 5, balance_after: 23,
        blocked: true, over_limit: false, reason: 'Missed round',
      }, { severity: 2 }],
    ])
  })

  it('warns once the amount typed would take the tab over its limit, and logs it', async () => {
    const { onAdjusted } = renderModal({ ...alice, tab_limit: 20 })
    chooseAdd()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: '5' } })
    expect(screen.getByRole('status')).toHaveTextContent("This takes Alice's tab over its £20.00 limit")
    apply('5')
    await waitFor(() => expect(onAdjusted).toHaveBeenCalledWith(5))
    expect(logEvent.mock.calls).toEqual([
      ['tab.added_despite_restriction', {
        member_id: 'm1', member_name: 'Alice', amount: 5, balance_after: 23,
        blocked: false, over_limit: true, limit: 20, reason: 'Missed round',
      }, { severity: 2 }],
    ])
  })

  it('adding up to exactly the limit is an ordinary add', async () => {
    const { onAdjusted } = renderModal({ ...alice, tab_limit: 20 })
    chooseAdd()
    fireEvent.change(screen.getByLabelText(/amount/i), { target: { value: '2' } })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    apply('2')
    await waitFor(() => expect(onAdjusted).toHaveBeenCalledWith(2))
    expect(logEvent).not.toHaveBeenCalled()
  })

  it('reducing a blocked, over-limit tab has no warning and no extra log entry', async () => {
    const { onAdjusted } = renderModal({ ...alice, tab_balance: 30, tab_blocked: true, tab_limit: 20 })
    // A tab with money on it opens on Reduce.
    expect(screen.getByRole('button', { name: 'Reduce (−)' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    apply('5', 'Wrote off')
    await waitFor(() => expect(onAdjusted).toHaveBeenCalledWith(-5))
    expect(logEvent).not.toHaveBeenCalled()
  })

  it('logs nothing when the adjustment itself fails', async () => {
    adjustTabBalance.mockRejectedValue(new Error('boom'))
    const { onAdjusted } = renderModal({ ...alice, tab_blocked: true })
    chooseAdd()
    apply('5')
    expect(await screen.findByRole('alert')).toHaveTextContent('boom')
    expect(onAdjusted).not.toHaveBeenCalled()
    expect(logEvent).not.toHaveBeenCalled()
  })
})
```

- [ ] **Step 2: Run them**

```bash
npm test -- --run src/components/members/AdjustTabModal.test.jsx
```

Expected: 2 failed (the blocked and the over-limit tests: `Unable to find an accessible element with the role "status"`), 4 passed.

- [ ] **Step 3: Imports**

In `src/components/members/AdjustTabModal.jsx`, replace lines 3-4:

```jsx
import { adjustTabBalance } from '../../lib/tabs'
import { useSessionStore } from '../../stores/sessionStore'
```

with:

```jsx
import { adjustTabBalance } from '../../lib/tabs'
import { hasTabLimit, tabAfterSale, wouldExceedTabLimit } from '../../lib/tabLimit'
import { logEvent } from '../../lib/audit/log'
import { useSessionStore } from '../../stores/sessionStore'

const FLAGGED = 'You can still add it to correct a mistake — it will be flagged in the log for Admin and Nikki.'
```

- [ ] **Step 4: The warning and the event**

Replace `handleSubmit` (lines 24-39):

```jsx
  async function handleSubmit(e) {
    e.preventDefault()
    const val = parseFloat(amount)
    if (!val || val <= 0) { setError('Enter a valid amount'); return }
    if (!reason.trim()) { setError('Reason is required'); return }
    const signed = direction === 'subtract' ? -val : val
    setSaving(true)
    setError(null)
    try {
      await adjustTabBalance(member.id, signed, reason.trim(), activeStaff?.id)
      onAdjusted(signed)
    } catch (err) {
      setError(err.message ?? 'Failed to adjust balance')
      setSaving(false)
    }
  }
```

with:

```jsx
  // Adding to a tab by hand is never stopped by a block or a limit: it is
  // how a mistake gets corrected. Staff are warned first, and it is
  // reported to the log at severity 2 so it reaches Admin and Nikki.
  const adding = direction === 'add'
  const blocked = !!member.tab_blocked
  const typed = Math.max(0, parseFloat(amount) || 0)
  const overLimit = adding && wouldExceedTabLimit(member.tab_balance, typed, member.tab_limit)
  const warning = !adding ? null
    : blocked ? `${member.name}'s tab is blocked. ${FLAGGED}`
    : overLimit ? `This takes ${member.name}'s tab over its £${Number(member.tab_limit).toFixed(2)} limit. ${FLAGGED}`
    : null

  async function handleSubmit(e) {
    e.preventDefault()
    const val = parseFloat(amount)
    if (!val || val <= 0) { setError('Enter a valid amount'); return }
    if (!reason.trim()) { setError('Reason is required'); return }
    const signed = direction === 'subtract' ? -val : val
    setSaving(true)
    setError(null)
    try {
      await adjustTabBalance(member.id, signed, reason.trim(), activeStaff?.id)
      if (adding && (blocked || overLimit)) {
        logEvent('tab.added_despite_restriction', {
          member_id: member.id, member_name: member.name, amount: val,
          balance_after: tabAfterSale(member.tab_balance, val),
          blocked, over_limit: overLimit,
          ...(hasTabLimit(member.tab_limit) ? { limit: Number(member.tab_limit) } : {}),
          reason: reason.trim(),
        }, { severity: 2 })
      }
      onAdjusted(signed)
    } catch (err) {
      setError(err.message ?? 'Failed to adjust balance')
      setSaving(false)
    }
  }
```

Then show the warning. Replace line 124:

```jsx
          {error && <p role="alert" className="ui-banner ui-banner-bad">{error}</p>}
```

with:

```jsx
          {warning && <p role="status" className="ui-banner ui-banner-warn">{warning}</p>}
          {error && <p role="alert" className="ui-banner ui-banner-bad">{error}</p>}
```

(The adjustment itself is already in the log as a database change. The event is extra: it is what says "this tab was blocked or over its limit at the time".)

- [ ] **Step 5: Run them, and the two screens that open this modal**

```bash
npm test -- --run src/components/members/AdjustTabModal.test.jsx src/components/members/MemberProfile.test.jsx src/pages/TabsPage.test.jsx
```

Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add src/components/members/AdjustTabModal.jsx src/components/members/AdjustTabModal.test.jsx
git commit -m "$(cat <<'EOF'
feat: Adjust Tab warns and logs when adding to a blocked or over-limit tab

Still allowed, so corrections stay possible; reported at severity 2.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 13: Audit log wording

**Files:**
- Modify: `src/lib/audit/describe.js` (`FIELD_LABELS`, lines 189-191 before PR A; `memberRow`, line 990; `describeEvent`, the `tab.sale_refused_blocked` case at line 2038; all moved by PR A)
- Test: `src/lib/audit/describe.test.js`

No database change is needed for the log (fact 6 in "Before you start"): the `members` row trigger captures `tab_limit` like any other column. Only the wording is added.

What the database will write, so the tests model real entries:

| What happened | `changed` on the `members` entry | `via` |
|---|---|---|
| Nikki sets, changes or removes a limit | `tab_limit` | `POST /rpc/set_tab_limit` |
| The owner changes who may unblock and set limits (SQL editor only) | `can_unblock_tabs` | none; actor `database` |

and two events reported by the till: `tab.sale_refused_over_limit` (Task 8) and `tab.added_despite_restriction` (Task 12). `eventCategory` already files every `tab.*` event under `tabs`.

- [ ] **Step 1: Write the failing tests**

In `src/lib/audit/describe.test.js`:

(a) Directly after PR A's test "has plain labels for the automatic-block columns", add:

```js
    it('describes a tab limit being set, changed and removed', () => {
      const limit = (from, to) => row('members', 'update', {
        pk: MO, subject: 'Mo Member', via: 'POST /rpc/set_tab_limit', changed: ['tab_limit'],
        old: { tab_limit: from }, new: { tab_limit: to },
      })
      const set = describeEntry(limit(null, 50), { names })
      expect(set.title).toBe('Set a £50.00 limit on Mo Member’s tab')
      expect(set.lines).toEqual([
        'The till refuses a tab sale that would take this tab over the limit (cash or card instead). Paying the tab off is never stopped',
      ])
      expect(set.category).toBe('tabs')

      const changed = describeEntry(limit(50, 75.5), { names })
      expect(changed.title).toBe('Changed the limit on Mo Member’s tab from £50.00 to £75.50')
      expect(changed.category).toBe('tabs')

      const removed = describeEntry(limit(50, null), { names })
      expect(removed.title).toBe('Removed the limit on Mo Member’s tab')
      expect(removed.lines).toEqual(['Drinks can go on this tab without a limit again'])
      expect(removed.category).toBe('tabs')

      // A limit of zero is a limit, not "no limit".
      expect(title(limit(null, 0))).toBe('Set a £0.00 limit on Mo Member’s tab')
      expect(title(limit(0, null))).toBe('Removed the limit on Mo Member’s tab')
    })

    it('describes a limit changed along with something else', () => {
      const entry = row('members', 'update', {
        pk: MO, subject: 'Mo Member', via: 'PATCH /members', changed: ['notes', 'tab_limit'],
        old: { notes: null, tab_limit: null }, new: { notes: 'Regular', tab_limit: 50 },
      })
      expect(describeEntry(entry, { names }).lines).toContain('Tab limit set to £50.00')
    })

    it('describes who may unblock tabs and set limits being changed', () => {
      const flag = (from, to) => row('members', 'update', {
        pk: KIM, subject: 'Kim Newstarter', changed: ['can_unblock_tabs'],
        old: { can_unblock_tabs: from }, new: { can_unblock_tabs: to },
      })
      expect(title(flag(false, true))).toBe('Allowed Kim Newstarter to unblock tabs and set tab limits')
      expect(title(flag(true, false))).toBe('Stopped Kim Newstarter unblocking tabs and setting tab limits')
    })

    it('has plain labels for the tab limit columns', () => {
      expect(fieldLabel('tab_limit')).toBe('tab limit')
      expect(fieldLabel('can_unblock_tabs')).toBe('permission to unblock tabs and set limits')
    })
```

(b) In the `cases` table, directly after the row that starts `['tab.sale_refused_blocked', event('tab.sale_refused_blocked', ...` (line 1212 before PR A), add:

```js
    ['tab.sale_refused_over_limit', event('tab.sale_refused_over_limit', { member_id: MO, member_name: 'Mo Member', total: 19.8, balance: 15, limit: 30, would_be: 34.8 }, { severity: 1 }), 'Refused to put £19.80 on Mo Member’s tab — it would go over the £30.00 limit', 'tabs'],
    ['tab.added_despite_restriction (blocked)', event('tab.added_despite_restriction', { member_id: MO, member_name: 'Mo Member', amount: 5, balance_after: 23, blocked: true, over_limit: false, reason: 'Missed round' }, { severity: 2 }), 'Added £5.00 by hand to Mo Member’s tab, which is blocked', 'tabs'],
    ['tab.added_despite_restriction (over limit)', event('tab.added_despite_restriction', { member_id: MO, member_name: 'Mo Member', amount: 5, balance_after: 23, blocked: false, over_limit: true, limit: 20, reason: 'Missed round' }, { severity: 2 }), 'Added £5.00 by hand to Mo Member’s tab, taking it over its £20.00 limit', 'tabs'],
```

(c) Directly above the test "adds the detail that matters under the sentence" (the first test after the `it.each(cases)` block), add:

```js
  it('gives the figures behind a refused or flagged tab entry', () => {
    const refused = describeEntry(event('tab.sale_refused_over_limit', {
      member_id: MO, member_name: 'Mo Member', total: 19.8, balance: 15, limit: 30, would_be: 34.8,
    }, { severity: 1 }), { names })
    expect(refused.lines).toEqual([
      'The tab stood at £15.00; this would have taken it to £34.80',
      'Nothing was charged; the till asked for cash or card instead',
    ])

    const added = describeEntry(event('tab.added_despite_restriction', {
      member_id: MO, member_name: 'Mo Member', amount: 5, balance_after: 23,
      blocked: true, over_limit: true, limit: 20, reason: 'Missed round',
    }, { severity: 2 }), { names })
    expect(added.title).toBe('Added £5.00 by hand to Mo Member’s tab, which is blocked')
    expect(added.lines).toEqual([
      'It is also over its £20.00 limit',
      'The tab now stands at £23.00',
      'Reason given: Missed round',
    ])
  })
```

(`row`, `event`, `title`, `names`, `MO`, `KIM`, `describeEntry` and `fieldLabel` are already defined or imported at the top of that file.)

- [ ] **Step 2: Run them**

```bash
npm test -- --run src/lib/audit/describe.test.js
```

Expected: the eight new tests fail (for example `expected 'Till reported: tab sale refused over limit' to be 'Refused to put £19.80 on Mo Member’s tab — it would go over the £30.00 limit'`, and `expected 'Tab limit' to be 'tab limit'`). Every existing test passes.

- [ ] **Step 3: Labels**

In `src/lib/audit/describe.js`, in `FIELD_LABELS`, find the two lines PR A added:

```js
  tab_block_auto: 'automatic tab block',
  tab_auto_unblocked_at: 'time the tab unblocked itself',
```

and add directly after them:

```js
  tab_limit: 'tab limit',
  can_unblock_tabs: 'permission to unblock tabs and set limits',
```

- [ ] **Step 4: Member rows**

In `memberRow`, inside `const part = key => { switch (key) {`, find:

```js
      case 'tab_balance':
        return `tab from ${money(before.tab_balance)} to ${money(after.tab_balance)}`
```

and add directly after it:

```js
      case 'tab_limit':
        return hasLimit(after.tab_limit) ? `tab limit set to ${money(after.tab_limit)}` : 'tab limit removed'
      case 'can_unblock_tabs':
        return after.can_unblock_tabs
          ? 'allowed to unblock tabs and set tab limits'
          : 'no longer allowed to unblock tabs or set tab limits'
```

Then, in the `if (main.length === 1) {` block, find this line (it is unique in the file):

```js
    if (key === 'tab_balance') {
```

and add directly **above** it:

```js
    // A spending limit on one member's tab, set through set_tab_limit by
    // Admin or Nikki. No limit is stored as nothing at all; zero is a limit.
    if (key === 'tab_limit') {
      const tab = `${possessive(safeName)} tab`
      const title = !hasLimit(after.tab_limit) ? `Removed the limit on ${tab}`
        : !hasLimit(before.tab_limit) ? `Set a ${money(after.tab_limit)} limit on ${tab}`
        : `Changed the limit on ${tab} from ${money(before.tab_limit)} to ${money(after.tab_limit)}`
      return {
        title,
        lines: [hasLimit(after.tab_limit)
          ? 'The till refuses a tab sale that would take this tab over the limit (cash or card instead). Paying the tab off is never stopped'
          : 'Drinks can go on this tab without a limit again'],
        category: 'tabs',
      }
    }
    if (key === 'can_unblock_tabs') {
      return {
        title: after.can_unblock_tabs
          ? `Allowed ${safeName} to unblock tabs and set tab limits`
          : `Stopped ${safeName} unblocking tabs and setting tab limits`,
      }
    }
```

Finally, directly above `function memberRow(entry, ctx) {` add the helper both of those use:

```js
// Is a tab limit set? (Zero is a limit; no limit is stored as nothing.)
const hasLimit = value => value !== null && value !== undefined
```

- [ ] **Step 5: The two till events**

In `describeEvent`, find the end of the blocked-tab case:

```js
    case 'tab.sale_refused_blocked': {
      const who = memberFrom(d, ctx)
      return out(`Refused to put ${has(d, 'total') ? `${money(d.total)} ` : 'a sale '}on ${who ? `${possessive(who)} tab` : 'a tab'} — the tab is blocked`,
        ['Nothing was charged; the till asked for cash or card instead'])
    }
```

and add directly after it:

```js
    case 'tab.sale_refused_over_limit': {
      const who = memberFrom(d, ctx)
      return out(`Refused to put ${has(d, 'total') ? `${money(d.total)} ` : 'a sale '}on ${who ? `${possessive(who)} tab` : 'a tab'} — it would go over the ${has(d, 'limit') ? `${money(d.limit)} ` : ''}limit`,
        [
          ...(has(d, 'balance') && has(d, 'would_be')
            ? [`The tab stood at ${money(d.balance)}; this would have taken it to ${money(d.would_be)}`]
            : []),
          'Nothing was charged; the till asked for cash or card instead',
        ])
    }
    // Adjust Tab > Add on a tab that was blocked, or past its limit. It is
    // allowed (corrections must stay possible), and reported so it is seen.
    case 'tab.added_despite_restriction': {
      const who = memberFrom(d, ctx)
      const limit = has(d, 'limit') ? `${money(d.limit)} ` : ''
      const why = d.blocked ? ', which is blocked'
        : d.over_limit ? `, taking it over its ${limit}limit`
        : ''
      return out(`Added ${has(d, 'amount') ? `${money(d.amount)} ` : 'an amount '}by hand to ${who ? `${possessive(who)} tab` : 'a tab'}${why}`,
        [
          ...(d.blocked && d.over_limit ? [`It is also over its ${limit}limit`] : []),
          ...(has(d, 'balance_after') ? [`The tab now stands at ${money(d.balance_after)}`] : []),
          ...(d.reason ? [`Reason given: ${d.reason}`] : []),
        ])
    }
```

- [ ] **Step 6: Run them**

```bash
npm test -- --run src/lib/audit/describe.test.js
```

Expected: all pass. If the `it.each(cases)` rows fail on `expectPlain`, the wording has picked up a word that test bans (`row`, `rpc`, `trigger`, `hash`, `uuid`, `null`, `undefined`, `NaN`): fix the wording, not the test.

- [ ] **Step 7: Commit**

```bash
git add src/lib/audit/describe.js src/lib/audit/describe.test.js
git commit -m "$(cat <<'EOF'
feat: log wording for tab limits, refused over-limit sales and flagged additions

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 14: Docs — the audit log page and the staff guide

**Files:**
- Modify: `docs/audit-log.md` (lines 16 and 19)
- Modify: `public/staff-guide.html` (one new line after the tip PR A added at line 363)

As PR A's Task 16 says: the owner's **main checkout** has an uncommitted rewrite of `public/staff-guide.html`. You cannot see it and must not touch it. Edit the worktree's copy, and say so in the pull request description (Task 15 does).

- [ ] **Step 1: `docs/audit-log.md`**

On line 16 (the "Every data change" row), replace:

```
a tab being blocked or unblocked,
```

with:

```
a tab being blocked or unblocked, a tab limit set, changed or removed,
```

On line 19 (the "Till actions" row), replace:

```
a tab sale refused because the tab is blocked,
```

with:

```
a tab sale refused because the tab is blocked or the sale would take it over its limit, an amount added by hand to a tab that is blocked or over its limit,
```

- [ ] **Step 2: The staff guide**

In `public/staff-guide.html`, find the tip PR A added. It is one line beginning:

```html
  <div class="tip"><strong>Tabs blocked on 10 December.</strong>
```

Directly after that line, add this as a new line:

```html
  <div class="tip"><strong>Tab limits.</strong> Admin or Nikki can put a limit on one member's tab &mdash; the most it is allowed to reach. When that member is on a sale the till shows it next to their tab, for example <strong>Tab: &pound;32.00 of &pound;50.00 limit</strong>. If the round would take them over, the Tab button greys out and says <strong>Over tab limit &mdash; take cash or card</strong>; nothing has gone wrong, just take cash or card for that round. A round that lands exactly on the limit is fine. A limit never stops anyone <strong>paying</strong>: Settle, Part of tab and One more &amp; settle tab all work as normal, and once the tab is paid down they can use it again. If Tab is still grey after they have paid some off or the limit was changed, press <strong>Remove</strong> and put the member back on the sale. On the Tabs page a limited tab shows <strong>Limit &pound;50.00</strong>, and <strong>Over limit</strong> if it has got past it. To set, change or remove a limit, Admin or Nikki opens the member's profile under <strong>Members</strong> and presses <strong>Set limit</strong>, <strong>Change limit</strong> or <strong>Remove limit</strong> (signed in with their own PIN). Nobody else can change a limit.</div>
```

- [ ] **Step 3: Check both**

```bash
grep -n "tab limit set, changed or removed\|over its limit" docs/audit-log.md
grep -n "<strong>Tab limits.</strong>\|Tabs blocked on 10 December" public/staff-guide.html
```

Expected: the first prints lines 16 and 19; the second prints two consecutive lines (363 and 364). Open `public/staff-guide.html` in a browser and read the new tip once.

- [ ] **Step 4: Commit**

```bash
git add docs/audit-log.md public/staff-guide.html
git commit -m "$(cat <<'EOF'
docs: tab limits in the staff guide and the audit log page

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 15: Everything together, then the pull request

**Files:** none new.

- [ ] **Step 1: The whole database suite from scratch**

```bash
supabase/tests/local-db.sh up && supabase/tests/local-db.sh test
```

Expected:

```
PASS audit.test.sql
PASS tab_auto_block.test.sql
PASS tab_late_orders.test.sql
PASS tab_limit.test.sql
```

`tab_auto_block.test.sql` is PR A's. It unblocks a tab as a PIN-verified staff member and asserts the trigger order; if it now fails, read its first `ASSERTION FAILED` line before touching anything: either `unblock_tab` (Task 4) or the trigger name (Task 3) has drifted from this plan.

- [ ] **Step 2: The whole till suite, lint and build**

```bash
npm test -- --run && npm run lint && npm run build
```

Expected: every test file passes, no lint errors, the build completes.

- [ ] **Step 3: Nothing left behind**

```bash
grep -rn "isTabBlocked" src member-app/src
git status --short
```

Expected: no output from `grep`. `git status` shows nothing under `src/`, `supabase/` or `public/` (untracked plan or spec files under `docs/superpowers/` are not part of this pull request; leave them).

- [ ] **Step 4: Stop the local database**

```bash
supabase/tests/local-db.sh down
```

- [ ] **Step 5: Push and open the pull request**

```bash
git push -u origin feat/tab-limits
gh pr create --base master --title "feat: per-member tab limits, set by Admin or Nikki" --body "$(cat <<'EOF'
## What

- `members.tab_limit` (pounds, empty = no limit). Admin or Nikki set, change or remove it on the member's profile, through a new `set_tab_limit` RPC that needs `can_unblock_tabs`, a PIN-verified staff session and a PIN on the account.
- The till refuses a TAB SALE that would take the tab over its limit: toast "This would take X's tab to £A — over their £B limit. Take cash or card", nothing written, logged as `tab.sale_refused_over_limit`. Landing exactly on the limit is allowed. Cash, card, Settle, Part of tab, One more & settle and Undo are never limited.
- Order panel: "Tab: £B of £L limit", Tab greyed out with "Over tab limit — take cash or card". A member who has a limit is re-read when they come onto a sale or the Till page reopens, so a tab paid down or a limit raised elsewhere un-greys Tab. Tabs page: "Limit £X" and "Over limit" tags.
- Adjust Tab > Add on a blocked or over-limit tab is still allowed, with a warning and a severity-2 log entry.
- A till can no longer write `tab_limit` or `can_unblock_tabs` directly (before this, a till session could give itself the unblock permission). `unblock_tab` now also needs a PIN-verified session. The toast for a refused limit or unblock now ends "— if that is you, sign out and sign in again with your PIN", because only Admin or Nikki can ever see it.

## Notes for review

- Limits are enforced at the till, like blocks: firm on an online till, best-effort offline or between two tills in the same second. `create_order_with_items` is deliberately not changed, because it also replays sales that were already served. Anything that slips through shows as "Over limit" on the Tabs page.
- Offline: the cached balance is bumped only for a tab sale the server stored; a sale that went to the queue is counted from the queue. (The design said to bump after any tab sale and also add the queue, which would count a queued sale twice.)
- Database tests are in a new file, `supabase/tests/tab_limit.test.sql`, not in `audit.test.sql`.
- The new trigger is named `members_guard_tab_limit` so that it sorts before PR A's `members_tab_auto_unblock`, which must stay the last BEFORE UPDATE trigger on `members`.
- `isTabBlocked` is replaced by `fetchTabStanding`. Its fallback request names its columns in a different order from `tabBlockAfterPayment` on purpose (the service worker caches Supabase GETs by URL).
- No change to the audit layer's own code, so no `auditlog.accept_manifest()`.
- `public/staff-guide.html` gained one tip ("Tab limits") after the 10 December tip. The main checkout has an uncommitted rewrite of this file: carry the paragraph across when reconciling.

## Test plan

- [x] `supabase/tests/local-db.sh up && supabase/tests/local-db.sh test` (4 files pass)
- [x] `npm test -- --run`, `npm run lint`, `npm run build`
- [ ] Owner: go-live checklist in docs/superpowers/plans/2026-12-07-tab-limits.md (note step 1: check Nikki's sign-ins are PIN-verified BEFORE merging)

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
```

---

## Go-live checklist

Not code. For the owner, in this order. Every query is read-only; run them through the usual wrapper (`supabase db query --linked`, inside `begin read only; ... rollback;`).

### Before merging

1. **Check that Admin and Nikki sign in with a PIN this database verified.** After this migration `unblock_tab` and `set_tab_limit` both refuse a staff session that is not PIN-verified. If their sessions are the "claimed" kind (the till vouched for the PIN because the database could not check it), they would lose the ability to **unblock tabs**, which matters most in the days after 10 December.

```sql
begin read only;
select m.name, m.can_unblock_tabs, m.pin_hash is not null as has_pin,
       auditlog.can_check_pin(m.id) as database_can_check_pin,
       s.trust, count(s.id) as sign_ins, max(s.started_at) as latest
  from members m
  left join auditlog.staff_sessions s
         on s.staff_id = m.id and s.started_at > now() - interval '30 days'
 where m.can_unblock_tabs
 group by m.id, m.name, m.can_unblock_tabs, m.pin_hash is not null, s.trust
 order by m.name, latest desc;
rollback;
```

   Expected: only Admin and Nikki are listed, `has_pin` and `database_can_check_pin` are true for both, and their recent sign-ins are `pin`. **If `database_can_check_pin` is false or the latest rows say `claimed`, do not merge yet.** A `claimed` sign-in means the database could not read that person's stored PIN itself (`staff_session_claim` refuses whenever it could have checked, `20261123120000_audit_log.sql` lines 1383-1408), so signing out and in again only gives another `claimed` session. The cure is to set that person's PIN again on the till (**Members** > their profile > **Set PIN**, entering the current PIN first), then sign out, sign in, and re-run this query until `database_can_check_pin` is true and the newest row says `pin`. If it still says `claimed` after that, stop and get it looked at before merging. A row with `sign_ins` 0 just means they have not signed in for 30 days: have them sign in once and re-run.

2. PR A must already be merged and live (this branch was cut from it). If this is going out before Thursday 10 December, finish PR A's checklist first: the job that blocks tabs does not depend on anything here.
3. Merge when the bar is shut or quiet. The migration takes a brief lock on `members` to add one column, one constraint and one trigger.

### Deploy order (verified in the repo)

4. Merging to `master` does two things by itself (`docs/till-device-setup.md` lines 29-35):
   - `.github/workflows/migrate.yml` runs `supabase db push --remote --yes`, because the push touches `supabase/migrations/**`. Watch the Action go green.
   - Vercel builds and deploys the till bundle.
   Either may finish first; both orders are safe. **Bundle first:** `selectMembers` falls back to `*` when `tab_limit` does not exist yet, `fetchTabStanding` asks again without the column and answers "no limit", so blocks work exactly as before; the Set limit button would get a "function not found" error and show "Could not save the tab limit — try again". **Migration first:** an old bundle ignores limits (it never reads the column) and keeps refusing blocked tabs; limits start being enforced on each till when it is reloaded.
5. Edge functions and the member app are not involved. Nothing to deploy by hand.

### After the Action is green (read-only checks)

6. The column, the constraint and the functions:

```sql
begin read only;
select column_name, data_type, numeric_precision, numeric_scale, is_nullable
  from information_schema.columns
 where table_schema = 'public' and table_name = 'members' and column_name = 'tab_limit';
select conname, pg_get_constraintdef(oid) from pg_constraint
 where conname = 'members_tab_limit_not_negative';
select p.proname, p.prosecdef as security_definer, p.proconfig,
       has_function_privilege('anon', p.oid, 'execute') as anon_can,
       has_function_privilege('authenticated', p.oid, 'execute') as till_can
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'public' and p.proname in ('set_tab_limit', 'unblock_tab');
select count(*) as members_with_a_limit from members where tab_limit is not null;
rollback;
```

   Expected: `tab_limit`, `numeric`, 10, 2, nullable; the constraint reads `CHECK (((tab_limit IS NULL) OR (tab_limit >= (0)::numeric)))`; both functions show `security_definer` true, a `search_path` in `proconfig`, `anon_can` false and `till_can` true; no member has a limit yet.

7. The triggers are in the right order:

```sql
begin read only;
select tgname from pg_trigger
 where tgrelid = 'public.members'::regclass and not tgisinternal
 order by tgname;
rollback;
```

   Expected to include, in this order: `aa_audit_guard_fields`, `members_guard_tab_limit`, `members_guard_tab_unblock`, `members_tab_auto_unblock`. Nothing may sort after `members_tab_auto_unblock` except `wallet_pass_on_email_add` and the `zz_audit_*` triggers (those are AFTER triggers).

8. The audit layer is content: `select auditlog.coverage();` shows empty `missing`, `disabled` and `repointed`; `select * from auditlog.failures order by id desc limit 5;` shows nothing new.

### Tills

9. Reload **every** till onto the new bundle (reload the page on each). A till that has not been reloaded does not enforce limits. Confirm from the audit log's build stamp rather than by trust:

```sql
begin read only;
select l.till_id, o.app_build, max(l.at) as last_seen
  from auditlog.log l
  join auditlog.origins o on o.id = l.origin_id
 where l.till_id is not null and l.at > now() - interval '12 hours'
 group by l.till_id, o.app_build
 order by l.till_id, last_seen desc;
rollback;
```

   Expected: for each till, the most recent row carries the build of the merge commit.

### First limit (with Nikki, on a till)

10. Nikki signs in with her PIN, opens a member under **Members**, presses **Set limit**, enters an amount a little above what that member owes, and saves. The profile shows the amount with Change limit and Remove limit.
11. Put that member on a sale. The order panel reads "Tab: £B of £L limit". Add drinks until the total would pass the limit: Tab greys out with "Over tab limit — take cash or card"; Cash, Card and One more & settle tab stay available. Clear the order without taking payment.
12. In the Log: "Set a £L limit on X's tab", by Nikki. Then have any other staff member open the same profile: they see the amount and no buttons.
13. If Nikki gets "Only Admin or Nikki can set a tab limit — if that is you, sign out and sign in again with your PIN" (or **Unblock Tab** is refused for her with the matching message): her sign-in on that till has lapsed (sessions last 24 hours) or was never registered. Sign out, make sure the till is online, sign in again with the PIN, and retry. If it is still refused, run the step 1 query: a `claimed` row means her PIN needs setting again, as described there.

### Staff

14. Send staff this (WhatsApp), once every till has been reloaded (step 9):

```
Hi all, one change on the till.

Some members now have a limit on their tab, set by Nikki.

- When they are on a sale you will see it, e.g. "Tab: £32.00 of £50.00 limit".
- If the round would take them over, the Tab button goes grey and says "Over tab limit — take cash or card". Nothing is broken, just take cash or card for that round.
- They can always PAY their tab (Settle, Part of tab, One more & settle). Once it is paid down they can use it again.
- If Tab stays grey after they have paid, press Remove and put them back on the sale.
- Only Admin or Nikki can set or change a limit, and only they can unblock a tab.

Any problems, ask Nikki.
```

### Known and accepted (from the design)

- **Best-effort offline and between tills.** The limit is checked by the till, not by the database. An offline till checks against the last balance it saw plus its own unsent tab sales; two tills ringing the same member within the same second can both pass. Anything that gets through shows as **Over limit** on the Tabs page, and the next tab sale is refused.
- **A slow connection can serve a remembered answer.** The service worker answers a Supabase read from its cache if the network takes longer than 5 seconds, so on a very poor connection the check may use a balance that is a round old (the same has always been true of the block check).
- **"Saved offline — will sync".** If a tab sale fails to save online and falls back to the queue, it is counted from the queue. If the server had in fact stored it, it is counted twice until the queue drains, which can refuse a round that should have been allowed; it corrects itself on the next sync.
- **The order panel can be a round behind.** It greys Tab out from the member row on the order. The check when Tab is pressed is the one that decides, so staff may occasionally see the toast without the button having been greyed first. The other way round, the member is re-read when they come onto the sale or the Till page is reopened, not while staff stay on the Till page: if Tab is still grey after they have paid some off or the limit was changed, press **Remove** and put the member back on the sale.
- **Offline, back online, offline again.** Rounds rung offline are counted from the queue. Once they have been sent the queue is empty (`syncPendingOrders` only deletes the queue entry), and this till's remembered balance for that member is only corrected the next time the member is looked up online. If the connection drops again before that, the next offline round is checked without them. It shows as **Over limit** on the Tabs page.
- **Adjust Tab can go past a limit or add to a blocked tab.** On purpose, for corrections. It warns, and Nikki sees "Added £X by hand to Y's tab, ..." flagged in the Log.
- **A refused direct write leaves no log entry.** If something tries to write `tab_limit` or `can_unblock_tabs` around the RPC, the database refuses it and the whole statement is undone, so nothing is recorded. That is the same as the existing unblock guard.
- **Who can unblock and set limits is changed only in the SQL editor** (`update members set can_unblock_tabs = ... where ...`), never from a till. It shows in the Log as "Allowed X to unblock tabs and set tab limits", tagged as made outside the till.
- **Limits are per member, not global**, and there is no limit on a member who has none set.

### Rollback

- Bundle: redeploy the previous Vercel build. An old bundle ignores `tab_limit`.
- Limits themselves: `update members set tab_limit = null where tab_limit is not null;` from the SQL editor turns every limit off without removing anything.
- The migration is additive and is left in place. If `unblock_tab`'s new rule has to be undone in a hurry, re-run the function body from `20261124120000_tab_unblock_admin_only.sql` lines 26-52 with its `revoke` and `grant`.
