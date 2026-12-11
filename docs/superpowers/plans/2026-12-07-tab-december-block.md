# One-off Tab Block on 10 December (PR A) Implementation Plan

> **Amended Friday 11 December 2026 (after the 10 December date was missed).** Where this document and the code disagree, the code and this note win.
>
> - The rule Nikki announced: every tab had to be settled by end of play on Thursday 10 December.
> - The block is no longer a 06:10 pg_cron job. It runs once, as migration `20261207120000_tab_auto_block.sql` is applied, and records itself in `tab_auto_block_runs` so it cannot run twice. It only acts between 11 and 31 December 2026.
> - Who is blocked: members not already blocked whose `tab_balance` is greater than everything put on the tab at or after `2026-12-11 06:00 UTC` (the end of the 10th's trading day). Payments count against the oldest debt first, whichever way they were made. Drinks count from when they were rung (`created_at`).
> - A staff Block pressed on an automatically blocked tab turns it into a hand block.
> - Everything else (self-lifting on full payment, hand blocks unchanged, undo re-blocks) is as written below.


> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** At 06:10 UTC on Thursday 10 December 2026 every tab with money owing is blocked automatically, and a tab blocked that way unblocks itself the moment it is paid in full, while blocks set by staff keep needing Admin or Nikki.

**Architecture:** One additive migration adds two columns to `members`, a block function run once by a self-removing `pg_cron` job, and a `BEFORE UPDATE` trigger that lifts an automatic block when the balance reaches zero, so every payment route is covered without restating any money function except `undo_tab_settlement` (which puts the block back). The till only reads the new flag: wording, two toasts after a payment, and a "Blocked — paid in full" row on the Tabs page. The audit log needs no database change (it captures whole rows generically); only its wording (`describe.js`) is extended.

**Tech Stack:** Postgres (Supabase) migrations and plpgsql triggers, pg_cron, plain-SQL tests run by `supabase/tests/local-db.sh`, React 19 + Vite, Vitest + Testing Library, PostgREST via supabase-js.

Spec: `docs/superpowers/specs/2026-12-07-tab-december-block-and-limits-design.md`, section "PR A". PR B (tab limits) is a separate plan and is not touched here.

---

## Before you start (read once)

**Where you work.** Only in the worktree `/Users/eoghainmclaughlin/Dionysus/.worktrees/tab-limits` (branch `feat/tab-dec-block-and-limits`, cut from master `ac9cce6`). Do not read or edit the parent checkout `/Users/eoghainmclaughlin/Dionysus`: it is 59 commits behind.

**JS tests.** The worktree has no `node_modules` yet. Once: `npm install` in the worktree root, and `npm install` in `member-app/`. The npm script is `"test": "vitest --passWithNoTests"` (watch mode), so always pass `--run`:

```bash
npm test -- --run src/lib/tabs.test.js        # one file
npm test -- --run                              # everything (root excludes member-app)
cd member-app && npm test -- --run             # the member app has its own vitest
```

**SQL tests.** `supabase/tests/local-db.sh` starts a throwaway local Postgres on a unix socket (never production), applies every file in `supabase/migrations`, then runs `supabase/tests/*.test.sql` in alphabetical order. CI runs neither these nor vitest: they are run by hand.

```bash
supabase/tests/local-db.sh up      # wipe + start cluster + apply ALL migrations
supabase/tests/local-db.sh test    # run every *.test.sql, prints PASS/FAIL per file (only ever straight after `up`: see quirks)
supabase/tests/local-db.sh psql    # poke around
supabase/tests/local-db.sh down    # stop and delete
```

Quirks, all read from the script:

- It needs Postgres **server** binaries (`initdb`, `pg_ctl`). It looks in `/opt/homebrew/opt/postgresql*/bin` and `/usr/local/opt/postgresql*/bin`; if it prints "Postgres server binaries not found; set PGBIN", run it as `PGBIN=/path/to/bin supabase/tests/local-db.sh up`.
- Migrations are applied only by `up` (it deletes the cluster and rebuilds; about a minute), and `audit.test.sql` commits its data and cannot be run twice on the same cluster: its setup is plain inserts of fixed ids with no clean-up, so a second run stops on a duplicate key and prints `FAIL audit.test.sql`. **Always run `supabase/tests/local-db.sh up && supabase/tests/local-db.sh test`, never `test` on its own**, whether or not a migration changed.
- `pg_cron` is an inert stand-in locally: `cron.schedule(name, schedule, command)` and `cron.unschedule(name)` only write to and delete from a table `cron.job (jobname, schedule, command)`. Nothing ever fires.
- `audit.test.sql` runs before `tab_auto_block.test.sql` and leaves its committed rows behind. So the new test must only make claims about its own rows.
- A failing test prints the psql output; the first `ASSERTION FAILED: ...` line is the one that matters.

**Conventions and where they live.**

| Convention | Where to read it |
|---|---|
| Staff-permission RPC + guard trigger pattern (`set_config('tabs.unblock_ok', 'on', true)` around the privileged UPDATE, trigger refuses till/member/anon otherwise) | `supabase/migrations/20261124120000_tab_unblock_admin_only.sql` |
| Money RPC hardening (`security definer`, `set search_path`, till-device check, `revoke ... from public, anon`, `grant ... to authenticated`). `CREATE OR REPLACE` silently resets definer and search_path if you leave them out, so a restated function restates all of it | `supabase/migrations/20261021190000_undo_tab_settlement.sql` |
| Who a change is attributed to (`auditlog.ctx()`: actor `till`/`member`/`anon`/`service`/`database`; `auditlog.via` for cron jobs) | `supabase/migrations/20261123120000_audit_log.sql` lines 370-507 and 2010-2020 |
| Audit wording | `src/lib/audit/describe.js` (`memberRow`, line 990) and `src/lib/audit/describe.test.js` |
| SQL test style | `supabase/tests/tab_late_orders.test.sql` (one transaction, `pg_temp.ok`, `rollback`) and `supabase/tests/audit.test.sql` (`t.req` shows how a PostgREST request is faked) |
| Bundle ahead of migration | `selectMembers` in `src/lib/members.js` lines 29-32: a "column does not exist" answer is retried with `*` |

**Facts verified in the code while planning (do not re-derive, but do not contradict):**

1. `BEFORE UPDATE` row triggers on `members` today, in firing order (Postgres fires same-kind triggers in name order): `aa_audit_guard_fields` (`before insert or update of pin_hash, tab_balance, auth_user_id, last_settled_at`; for a till's *direct* write it puts `tab_balance` back to the old value) then `members_guard_tab_unblock` (`before update of tab_blocked`; Task 4 widens it to `tab_blocked, tab_block_auto, tab_auto_unblocked_at`). Nothing else stops a till writing a `members` column directly: the RLS policy "Till device full access" (`20260610170000_till_device_rls.sql` lines 77-78) lets a till session update any row. `aa_audit_guard` on `members` is `before delete` only. The audit capture trigger `zz_audit_capture` is an `AFTER` trigger, so it records the row as it finally is, including anything a `BEFORE` trigger changed.
2. A column-specific trigger (`before update of tab_blocked`) fires only when that column is in the statement's `SET` list. A change made to the column by another `BEFORE` trigger does not make it fire.
3. The new trigger is therefore named **`members_tab_auto_unblock`**, not the spec's `members_auto_unblock`. `members_tab_...` sorts after both `aa_audit_guard_fields` and `members_guard_tab_unblock`; `members_auto_...` would sort *before* the guard. Running last means: (a) a balance a direct till write tried to zero has already been put back, so it cannot lift a block; (b) the guard has already judged what the *caller* asked for, so it never mistakes the trigger's own lift for a till unblocking, even when the statement itself lists `tab_blocked`; (c) the trigger sees the final `tab_blocked` and can keep `tab_block_auto` in step with it.
4. `undo_tab_settlement(uuid, uuid)` has exactly one definition, in `20261021190000_undo_tab_settlement.sql` lines 91-170. No later migration restates it.
5. The audit manifest (`auditlog.manifest()`) fingerprints only functions in schema `auditlog`, public functions named `staff_*`, `audit_*`, `log_product_price_*`, and the triggers `zz_audit_*` / `aa_audit_*`. Nothing in this plan touches those, so **no `auditlog.accept_manifest()` call is needed**. New columns are captured automatically (`to_jsonb(NEW)`). `supabase/schema.sql` and `supabase/seed.sql` are the original snapshot and already lack `tab_blocked`; they are not updated.
6. A change made by a cron job is recorded with actor `database`, which the capture trigger always files at severity 2 with the flag `outside_the_till`. So the morning of the 10th produces one alert per blocked member in the Log, shown as done by "Automatic job". That is acceptable (it is the list of who was blocked) and changing it would mean restating the 150-line capture function three days before a hard date.
7. `supabase/tests/audit.test.sql` lines 1249-1256 are stale: they expect a till's plain `UPDATE ... tab_blocked = false` to succeed, which `members_guard_tab_unblock` (added a day after that test) refuses with an exception. With `ON_ERROR_STOP` the file stops there. Task 1 fixes it. (Established by reading; the local database was not started while planning.)

---

## File Structure

| File | Create / Modify | Responsibility |
|---|---|---|
| `supabase/tests/audit.test.sql` | Modify lines 1249-1256 | Stale assertion: a till's plain UPDATE can no longer unblock |
| `supabase/tests/tab_auto_block.test.sql` | Create | Every PR A database rule, as one rolled-back transaction |
| `supabase/migrations/20261207120000_tab_auto_block.sql` | Create | Columns, `auto_block_outstanding_tabs()`, `run_tab_auto_block_dec_2026()`, the cron job, the extended guard (also protects `tab_block_auto` and `tab_auto_unblocked_at`), the self-lifting trigger, `undo_tab_settlement` restated |
| `src/lib/members.js` | Modify lines 15-16 | `MEMBER_COLUMNS` gains `tab_block_auto` |
| `src/lib/members.test.js` | Modify line 194 | Column list assertion |
| `src/lib/tabBlock.js` | Create | Pure wording helpers (no Supabase import, so component tests need no mock): `autoBlockLabel`, `TAB_BLOCK_NOTICES` |
| `src/lib/tabBlock.test.js` | Create | Tests for the above |
| `src/lib/tabs.js` | Modify lines 37-66, add after line 121 | `fetchOpenTabs` also returns blocked zero-balance members; new `tabBlockAfterPayment` (capped at 3 seconds) |
| `src/lib/tabs.test.js` | Modify | Tests for both |
| `src/pages/TabsPage.jsx` | Modify | Automatic / paid-in-full wording, zero-balance rows, rows that lift themselves |
| `src/pages/TabsPage.test.jsx` | Modify | Tests for the above |
| `src/components/members/MemberProfile.jsx` | Modify lines 206-211 | Automatic block wording |
| `src/components/members/MemberProfile.test.jsx` | Modify | Test for the wording |
| `src/components/members/SettleTabModal.jsx` | Modify lines 113-123 | Toast after a payment clears a blocked tab (full and part payment) |
| `src/components/members/SettleTabModal.test.jsx` | Modify | Tests for the toasts |
| `src/pages/TillPage.jsx` | Modify lines 8, 124-126, 261-274; add after line 144 | Same toast for "one more and settle"; refresh a blocked member on the sale (a block that lifted on the Tabs page, in the members' app or on the other till); the "tab is blocked" toast says when the block is automatic |
| `src/pages/TillPage.test.jsx` | Modify | Tests for the toasts, the refresh and the wording |
| `src/lib/audit/describe.js` | Modify lines 189-191, 1012-1040 | Labels and titles for automatic blocks |
| `src/lib/audit/describe.test.js` | Modify | Tests for the titles |
| `member-app/src/stores/authStore.js` | Modify lines 40-47 | Member row also reads `tab_blocked, tab_block_auto`, tolerating a missing column |
| `member-app/src/stores/authStore.member.test.js` | Create | Tests for that read |
| `member-app/src/pages/MyTabPage.jsx` | Modify lines 43-47 | One line when blocked |
| `member-app/src/pages/MyTabPage.blocked.test.jsx` | Create | Tests for that line |
| `public/staff-guide.html` | Modify the "Tabs nobody is paying" tip, add one tip after it | Staff wording (after asking the owner about their uncommitted rewrite: Task 16 Step 0) |
| `docs/superpowers/specs/2026-12-07-tab-december-block-and-limits-design.md`, `docs/superpowers/plans/2026-12-07-tab-december-block.md` | Commit as they are (Task 17) | Both are untracked in the worktree; the pull request points at the go-live checklist in this plan |

Not changed, on purpose: `settle_tab`, `record_tab_payment`, `adjust_tab_balance`, `create_order_with_items`, `unblock_tab` (the trigger covers them all); `OrderPanel.jsx`, `MemberLookup.jsx`, `MemberList.jsx` (they already say "Tab blocked" for any block, which stays true; `OrderPanel` reads `activeMember.tab_blocked` from the store, so it follows the refresh added to `TillPage` in Task 13 without a change of its own); `docs/audit-log.md` ("a tab being blocked or unblocked" already covers it).

The one piece of wording beyond the spec's list: the till's toast when an automatically blocked member is put on a sale (Task 13 Step 5), so staff at the bar can tell "pay it off and you're fine" from "see Nikki" without opening the Tabs page. It is a single ternary; drop that step and its two tests if the owner would rather keep the old toast for every block.

Public names introduced: columns `members.tab_block_auto`, `members.tab_auto_unblocked_at`; functions `auto_block_outstanding_tabs()`, `run_tab_auto_block_dec_2026(date)`, `members_tab_auto_unblock()`; trigger `members_tab_auto_unblock`; cron job `tab-auto-block-dec-2026`; transaction setting `tabs.auto_block_ok`; JS exports `autoBlockLabel`, `TAB_BLOCK_NOTICES` (`src/lib/tabBlock.js`), `tabBlockAfterPayment` (`src/lib/tabs.js`). No new audit event names.

---

### Task 1: Fix the stale unblock assertion in audit.test.sql

**Files:**
- Modify: `supabase/tests/audit.test.sql:1249-1256`

- [ ] **Step 1: See the baseline fail**

```bash
supabase/tests/local-db.sh up && supabase/tests/local-db.sh test
```

Expected: `local db up: NN migrations applied`, then `FAIL audit.test.sql` with `ERROR:  Only Admin or Nikki can unblock a tab` in the output, and `PASS tab_late_orders.test.sql`. If `audit.test.sql` fails with a *different* message, stop and report it: that is outside this plan.

- [ ] **Step 2: Replace lines 1249-1256**

Find this block (it is the only place `tab_balance = 99` appears):

```sql
-- A protected figure slipped into the same edit is still refused; the unblock itself stands.
begin;
select t.req('till1', 'PATCH', '/members', :'kim_token');
update members set tab_blocked = false, tab_blocked_at = null, tab_blocked_by = null, tab_balance = 99
 where id = '5a000000-0000-0000-0000-0000000000f1';
commit;
select t.ok((select not tab_blocked and tab_balance = 0 from members where id = '5a000000-0000-0000-0000-0000000000f1'),
  'unblocking with a balance change in the same edit: unblocked, balance untouched');
```

Replace it with:

```sql
-- Unblocking is NOT an ordinary edit (20261124120000_tab_unblock_admin_only):
-- a till's plain UPDATE is refused outright, whoever is signed in, and
-- nothing else slipped into the same edit is applied either.
begin;
select t.req('till1', 'PATCH', '/members', :'kim_token');
select t.ok(t.refused($sql$update members set tab_blocked = false, tab_blocked_at = null, tab_blocked_by = null, tab_balance = 99
   where id = '5a000000-0000-0000-0000-0000000000f1'$sql$),
  'a till''s plain UPDATE cannot unblock a tab');
commit;
select t.ok((select tab_blocked and tab_balance = 0 from members where id = '5a000000-0000-0000-0000-0000000000f1'),
  'a refused unblock leaves the tab blocked and the balance untouched');
```

(`t.refused` is defined at line 43 of the same file: it runs the statement and returns true if it raised.)

- [ ] **Step 3: Run and see it pass**

```bash
supabase/tests/local-db.sh up && supabase/tests/local-db.sh test
```

Expected: `PASS audit.test.sql` and `PASS tab_late_orders.test.sql`.

- [ ] **Step 4: Commit**

```bash
git add supabase/tests/audit.test.sql
git commit -m "$(cat <<'EOF'
test: a till's plain UPDATE can no longer unblock a tab

The assertion predates 20261124120000_tab_unblock_admin_only and stopped
audit.test.sql at the first refused unblock.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 2: Write the failing database test

**Files:**
- Create: `supabase/tests/tab_auto_block.test.sql`

The whole test is written now; Tasks 3, 4 and 5 each move the point where it fails further down until it passes.

How the test fakes callers: `auditlog.ctx()` works out who is calling from the same settings PostgREST sets (`request.jwt.claims`, `request.headers`, `request.method`, `request.path`) and caches the answer for the transaction in `auditlog.ctx_cache`. The helper `pg_temp.caller` sets those, clears the cache, and switches role. A till is "signed in as" someone by a row in `auditlog.staff_sessions` whose `token_hash` is the SHA-256 of the `x-staff-session` header.

- [ ] **Step 1: Create the test file**

```sql
-- Tests for 20261207120000_tab_auto_block.sql: the one-off block of
-- outstanding tabs on 10 December 2026, automatic blocks that lift
-- themselves when the tab clears, and undo putting the block back.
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
  ('7ab10000-0000-0000-0000-00000000000a', 'Adjusted To Zero', 'T-AB-10', 5.00);

update members
   set tab_blocked = true, tab_blocked_at = now() - interval '3 days',
       tab_blocked_by = '7ab10000-0000-0000-0000-0000000000e2'
 where id = '7ab10000-0000-0000-0000-000000000003';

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

select pg_temp.ok(not has_function_privilege('authenticated', 'auto_block_outstanding_tabs()', 'execute')
              and not has_function_privilege('anon', 'auto_block_outstanding_tabs()', 'execute'),
  'a till, a member or an anonymous caller cannot run the block');
select pg_temp.ok(not has_function_privilege('authenticated', 'run_tab_auto_block_dec_2026(date)', 'execute')
              and not has_function_privilege('anon', 'run_tab_auto_block_dec_2026(date)', 'execute'),
  'nor the job that runs it');

select pg_temp.ok(exists (select 1 from cron.job
                           where jobname = 'tab-auto-block-dec-2026' and schedule = '10 6 10 12 *'
                             and command like '%run_tab_auto_block_dec_2026()%'),
  'the job is scheduled for 06:10 UTC on 10 December');

-- Fired on a 10 December that is not 2026's: blocks nobody, removes itself.
select pg_temp.caller('database');
select pg_temp.ok(run_tab_auto_block_dec_2026(date '2027-12-10') = 0, 'in any other year the job blocks nobody');
select pg_temp.ok((select not tab_blocked from members where id = '7ab10000-0000-0000-0000-000000000001'),
  'and the tab is untouched');
select pg_temp.ok(not exists (select 1 from cron.job where jobname = 'tab-auto-block-dec-2026'),
  'and it has unscheduled itself');

-- The real run. (The cache is cleared so the job's own name is picked up,
-- as it would be in the job's own fresh transaction.)
select pg_temp.caller('database');
select run_tab_auto_block_dec_2026(date '2026-12-10') as blocked_count \gset
select pg_temp.ok(:blocked_count >= 8, 'the job reports how many tabs it blocked');

select pg_temp.ok((select tab_blocked and tab_block_auto and tab_blocked_at is not null and tab_blocked_by is null
                     from members where id = '7ab10000-0000-0000-0000-000000000001'),
  'a tab with money owing is blocked, marked automatic, with nobody named');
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
  'the log records the block as made by the job');

select pg_temp.ok(auto_block_outstanding_tabs() = 0, 'running it again changes nothing');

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
```

- [ ] **Step 2: Run it and see it fail**

`up` first, even though no migration has changed: `audit.test.sql` already ran on this cluster in Task 1 and cannot run on it twice (see the quirks in "Before you start").

```bash
supabase/tests/local-db.sh up && supabase/tests/local-db.sh test
```

Expected: `PASS audit.test.sql`, then `FAIL tab_auto_block.test.sql` with `ERROR:  function "auto_block_outstanding_tabs()" does not exist`, then `PASS tab_late_orders.test.sql`.

- [ ] **Step 3: Commit**

```bash
git add supabase/tests/tab_auto_block.test.sql
git commit -m "$(cat <<'EOF'
test: one-off tab block and self-lifting automatic blocks (failing)

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 3: Migration part 1 — columns, the block, the one-shot job

**Files:**
- Create: `supabase/migrations/20261207120000_tab_auto_block.sql`

The latest existing migration is `20261125120000_orders_recorded_at.sql`; `20261207120000` sorts after it.

Decisions already made, with reasons:

- `cron.schedule` is called **unguarded** (like `20260726101000_monthly_report_cron_0800.sql`, unlike the guarded audit schedules): this job has a hard date, so a database without `pg_cron` must fail the migration loudly rather than record a quiet failure. The local test database has a stand-in, so tests are unaffected.
- The job calls a small wrapper, `run_tab_auto_block_dec_2026()`, rather than `auto_block_outstanding_tabs()` directly, for three things the bare function should not do: name itself in the audit log (`auditlog.via`, the same mechanism `auditlog.seal_job()` uses), refuse to block in any year but 2026 (the cron pattern `10 6 10 12 *` matches every 10 December), and unschedule itself without letting a failure there roll back the block.
- `auto_block_outstanding_tabs()` itself has no date check, so it can be run by hand, as the spec requires.

- [ ] **Step 1: Create the migration with part 1**

```sql
-- One-off block of outstanding tabs on 10 December 2026, and automatic
-- blocks that lift themselves.
--
-- Asked for by Nikki: tabs still unpaid on the morning of Thursday 10
-- December are switched to blocked. A tab blocked that way unblocks itself
-- as soon as it is paid in full. A block a member of staff sets by hand is
-- unchanged: it stays until Admin or Nikki lifts it, even after payment.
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

-- Blocks every tab with money owing that is not already blocked, and marks
-- the block automatic. Returns how many it blocked.
--
-- ONE statement on purpose: an UPDATE re-checks its WHERE clause on each
-- row under that row's lock, so a payment landing at the same moment is
-- either already counted (balance zero: not blocked) or waits and then
-- lifts the block through the trigger below.
--
-- Members staff have already blocked are skipped by "not tab_blocked" and
-- so keep their manual block exactly as it is. Safe to run again: a second
-- run finds nothing to do.
create or replace function auto_block_outstanding_tabs()
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  update members
     set tab_blocked = true,
         tab_blocked_at = now(),
         tab_blocked_by = null,
         tab_block_auto = true
   where coalesce(tab_balance, 0) > 0
     and not tab_blocked;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Not for tills, members or anonymous callers: the job and the SQL editor only.
revoke execute on function auto_block_outstanding_tabs() from public, anon, authenticated;

-- What the pg_cron job runs. Separate from the function above so that the
-- function stays a plain "block what is outstanding now" that can be run
-- by hand, while the job:
--   * names itself in the audit log. auditlog.ctx() reads auditlog.via for
--     work that is not an API request (as auditlog.seal_job does), so each
--     block is recorded as made by "Automatic job", not by "someone working
--     directly in the database". Must be set before anything in this
--     transaction asks who is calling.
--   * only blocks on 10 December 2026. The cron pattern has no year, so a
--     job that survived would otherwise fire again in 2027.
--   * removes itself. In its own block: failing to unschedule must not
--     undo the block that has just been made.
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

  if p_today = date '2026-12-10' then
    v_count := auto_block_outstanding_tabs();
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

-- 06:10 UTC on 10 December (GMT in December, so 06:10 at the bar): ten
-- minutes after the trading day of the 9th ends (06:00 cutoff), so every
-- balance is for drinks up to the 9th. Not guarded with an exception
-- handler, unlike the audit schedules: this job has a date to keep, so if
-- pg_cron is missing the migration must fail where someone will see it.
-- cron.schedule() by name replaces an existing job of the same name.
select cron.schedule(
  'tab-auto-block-dec-2026',
  '10 6 10 12 *',
  'select run_tab_auto_block_dec_2026()'
);
```

- [ ] **Step 2: Rebuild and run**

```bash
supabase/tests/local-db.sh up && supabase/tests/local-db.sh test
```

Expected: `PASS audit.test.sql`, then `FAIL tab_auto_block.test.sql` with `ASSERTION FAILED: a full payment lifts an automatic block` (all of section A and the part-payment check now pass), then `PASS tab_late_orders.test.sql`.

- [ ] **Step 3: Commit**

```bash
git add supabase/migrations/20261207120000_tab_auto_block.sql
git commit -m "$(cat <<'EOF'
feat: one-off automatic block of outstanding tabs on 10 December

members.tab_block_auto and tab_auto_unblocked_at, auto_block_outstanding_tabs()
and a pg_cron job at 06:10 UTC on 10 Dec 2026 that removes itself.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 4: Migration part 2 — the guard and the self-lifting trigger

**Files:**
- Modify: `supabase/migrations/20261207120000_tab_auto_block.sql` (append)

`members_guard_tab_unblock()` is restated from its only definition (`20261124120000_tab_unblock_admin_only.sql` lines 54-69) with its `security definer` and `search_path`, plus two rules: a till, member or anonymous caller can change neither `tab_block_auto` nor `tab_auto_unblocked_at`. Its trigger is recreated to also fire when a statement names either column. `unblock_tab` is **not** restated: its UPDATE names neither, and the new trigger clears the flag for it.

Why `tab_auto_unblocked_at` is guarded too (the spec names only `tab_block_auto`): `undo_tab_settlement` decides whether to put a block back by reading it (Task 5). A till session may PATCH any `members` column that no trigger protects, so without this rule the route the spec says undo must close stays open to a hand-made request: settle in full (the block lifts), PATCH `tab_auto_unblocked_at = null`, undo. The balance comes back and the block does not.

- [ ] **Step 1: Append part 2 to the migration**

```sql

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
```

- [ ] **Step 2: Rebuild and run**

```bash
supabase/tests/local-db.sh up && supabase/tests/local-db.sh test
```

Expected: `PASS audit.test.sql`, then `FAIL tab_auto_block.test.sql` with `ASSERTION FAILED: undoing the payment that lifted an automatic block puts the block back` (sections A and B now pass), then `PASS tab_late_orders.test.sql`.

- [ ] **Step 3: Commit**

```bash
git add supabase/migrations/20261207120000_tab_auto_block.sql
git commit -m "$(cat <<'EOF'
feat: automatic tab blocks lift themselves when the tab clears

members_tab_auto_unblock fires last of the BEFORE UPDATE triggers on
members; the unblock guard also refuses direct writes of tab_block_auto
and tab_auto_unblocked_at.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 5: Migration part 3 — undo puts the block back

**Files:**
- Modify: `supabase/migrations/20261207120000_tab_auto_block.sql` (append)

Restated from `20261021190000_undo_tab_settlement.sql` lines 91-170, the only definition. Three differences from that body, and nothing else: two new variables; the member lock (`perform 1 from members ... for update`) becomes a `select ... into ... for update` so the block state is read under the lock; and the re-block after the balance is restored.

The re-block is a **second** UPDATE on purpose: the audit log then shows two entries (balance put back; tab blocked automatically) instead of one muddled one.

- [ ] **Step 1: Append part 3 to the migration**

```sql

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
```

- [ ] **Step 3: Commit**

```bash
git add supabase/migrations/20261207120000_tab_auto_block.sql
git commit -m "$(cat <<'EOF'
feat: undoing the payment that lifted an automatic tab block puts it back

undo_tab_settlement restated from 20261021190000 with its hardening.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 6: The production preview query (hand to the owner; run nothing)

**Files:** none. This task produces text for the owner. **Do not run it yourself and do not connect to production.**

- [ ] **Step 1: Give the owner this exact SQL**

It is read-only twice over: every statement is a `select`, and the whole thing sits in a read-only transaction that is rolled back. The owner runs it through their usual read-only production wrapper. It does not need the migration to be deployed.

```sql
begin read only;

-- Who the job WOULD block at 06:10 on Thursday 10 December: money owing,
-- not already blocked by staff. Same rule as auto_block_outstanding_tabs().
select m.name,
       m.membership_number,
       m.membership_tier,
       m.tab_balance
  from members m
 where coalesce(m.tab_balance, 0) > 0
   and not m.tab_blocked
 order by m.tab_balance desc, m.name;

-- How many, and how much.
select count(*) as tabs_to_block, coalesce(sum(m.tab_balance), 0) as total_owed
  from members m
 where coalesce(m.tab_balance, 0) > 0
   and not m.tab_blocked;

-- For reference: tabs staff have already blocked by hand. The job leaves
-- these exactly as they are.
select m.name, m.membership_number, m.tab_balance, m.tab_blocked_at
  from members m
 where m.tab_blocked
 order by m.name;

rollback;
```

- [ ] **Step 2: Tell the owner what to look for**

- The first list is what Nikki should see before the 10th. Staff tabs (`membership_tier = 'staff'`) and house tabs are on it like anyone else: there is no exemption in code. Anything that should not be blocked is handled by Nikki clearing or adjusting that tab before 06:10 on the 10th.
- A balance with no drinks behind it (a half-failed "remove drink", out of scope here) will show up on this list too. That is the moment to put it right with Adjust Tab.
- Run it again on the evening of the 9th: the list changes as people pay.

---

### Task 7: `MEMBER_COLUMNS` gains `tab_block_auto`

**Files:**
- Modify: `src/lib/members.js:15-16`
- Test: `src/lib/members.test.js:194`

A till can load this bundle before the migration lands. That case is already handled and needs no new code: `selectMembers` (lines 29-32) retries with `*` when PostgREST answers "column does not exist" (`42703` / `PGRST204`), and the existing test "falls back to * ... on a database missing a listed column" covers it.

- [ ] **Step 1: Make the test fail**

In `src/lib/members.test.js`, change the column list on line 194 from:

```js
    for (const column of ['id', 'name', 'membership_number', 'tab_balance', 'tab_blocked', 'renewal_date', 'active']) {
```

to:

```js
    for (const column of ['id', 'name', 'membership_number', 'tab_balance', 'tab_blocked', 'tab_block_auto', 'renewal_date', 'active']) {
```

- [ ] **Step 2: Run it**

```bash
npm test -- --run src/lib/members.test.js
```

Expected: 1 failed, in the test that reads `MEMBER_COLUMNS` (`expected [ 'id', 'name', ... ] to include 'tab_block_auto'`).

- [ ] **Step 3: Add the column**

In `src/lib/members.js`, replace lines 15-16:

```js
export const MEMBER_COLUMNS = 'id, name, membership_number, phone, email, membership_tier, tab_balance, renewal_date, '
  + 'favourite_drinks, notes, active, created_at, auth_user_id, last_settled_at, tab_blocked, tab_blocked_at, tab_blocked_by'
```

with:

```js
export const MEMBER_COLUMNS = 'id, name, membership_number, phone, email, membership_tier, tab_balance, renewal_date, '
  + 'favourite_drinks, notes, active, created_at, auth_user_id, last_settled_at, tab_blocked, tab_blocked_at, tab_blocked_by, '
  + 'tab_block_auto'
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
feat: the till reads members.tab_block_auto

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 8: Wording helpers (`src/lib/tabBlock.js`)

**Files:**
- Create: `src/lib/tabBlock.js`
- Test: `src/lib/tabBlock.test.js`

Kept apart from `src/lib/tabs.js` because that file imports the Supabase client; a pure module can be used by components whose tests mock `lib/tabs` wholesale (`TabsPage.test.jsx`, `MemberProfile.test.jsx`) without touching those mocks.

- [ ] **Step 1: Write the failing test**

Create `src/lib/tabBlock.test.js`:

```js
// src/lib/tabBlock.test.js
import { describe, it, expect } from 'vitest'
import { autoBlockLabel, TAB_BLOCK_NOTICES } from './tabBlock'

describe('autoBlockLabel', () => {
  it('names the day an automatic block was made and says how it lifts', () => {
    const member = { tab_blocked: true, tab_block_auto: true, tab_blocked_at: '2026-12-10T06:10:00.000Z' }
    expect(autoBlockLabel(member)).toBe('Blocked automatically on 10 Dec — lifts when the tab is paid')
  })

  it('leaves the day out when it is not known', () => {
    expect(autoBlockLabel({ tab_blocked: true, tab_block_auto: true, tab_blocked_at: null }))
      .toBe('Blocked automatically — lifts when the tab is paid')
    expect(autoBlockLabel({ tab_blocked: true, tab_block_auto: true, tab_blocked_at: 'not a date' }))
      .toBe('Blocked automatically — lifts when the tab is paid')
  })

  it('is null for a block staff set by hand, so callers keep their own wording', () => {
    expect(autoBlockLabel({ tab_blocked: true, tab_block_auto: false, tab_blocked_at: '2026-12-01T20:00:00.000Z' })).toBeNull()
    // A row from a database (or a cached row) without the column yet.
    expect(autoBlockLabel({ tab_blocked: true })).toBeNull()
  })

  it('is null when the tab is not blocked, or there is no member', () => {
    expect(autoBlockLabel({ tab_blocked: false, tab_block_auto: true })).toBeNull()
    expect(autoBlockLabel(null)).toBeNull()
    expect(autoBlockLabel(undefined)).toBeNull()
  })
})

describe('TAB_BLOCK_NOTICES', () => {
  it('has the two messages staff see after a payment clears a blocked tab', () => {
    expect(TAB_BLOCK_NOTICES.lifted).toEqual({ message: 'Tab paid — block lifted', type: 'success' })
    expect(TAB_BLOCK_NOTICES.still_blocked).toEqual({
      message: 'Paid in full — tab is still blocked. Admin or Nikki can unblock it.',
      type: 'error',
    })
  })
})
```

- [ ] **Step 2: Run it**

```bash
npm test -- --run src/lib/tabBlock.test.js
```

Expected: FAIL, `Failed to resolve import "./tabBlock"`.

- [ ] **Step 3: Write the module**

Create `src/lib/tabBlock.js`:

```js
// src/lib/tabBlock.js
//
// Wording for tab blocks. Pure: no database client, so any component can
// use it and its tests need no mocks.
//
// Two kinds of block (members.tab_block_auto):
//   automatic  made by the system (the one-off block of 10 December 2026).
//              Lifts itself, in the database, the moment the tab is paid
//              in full.
//   manual     set by a member of staff. Stays until Admin or Nikki lifts
//              it, even after the tab is paid.

/**
 * The line shown for an AUTOMATIC block, or null for anything else (not
 * blocked, or blocked by staff), so callers keep their existing wording:
 *   autoBlockLabel(member) ?? 'Tab blocked'
 */
export function autoBlockLabel(member) {
  if (!member?.tab_blocked || !member?.tab_block_auto) return null
  const at = member.tab_blocked_at ? new Date(member.tab_blocked_at) : null
  const day = at && !Number.isNaN(at.getTime())
    ? at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'Europe/London' })
    : null
  return `Blocked automatically${day ? ` on ${day}` : ''} — lifts when the tab is paid`
}

/**
 * What to tell staff after a payment cleared a blocked tab, keyed by the
 * answer from tabBlockAfterPayment (lib/tabs.js). `type` is the toast type.
 * "still_blocked" is the red toast on purpose: the customer has just paid
 * and will assume they can use the tab again.
 */
export const TAB_BLOCK_NOTICES = {
  lifted: { message: 'Tab paid — block lifted', type: 'success' },
  still_blocked: { message: 'Paid in full — tab is still blocked. Admin or Nikki can unblock it.', type: 'error' },
}
```

- [ ] **Step 4: Run it**

```bash
npm test -- --run src/lib/tabBlock.test.js
```

Expected: 5 passed.

- [ ] **Step 5: Commit**

```bash
git add src/lib/tabBlock.js src/lib/tabBlock.test.js
git commit -m "$(cat <<'EOF'
feat: wording for automatic tab blocks and the after-payment notices

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 9: `fetchOpenTabs` lists paid-off blocked tabs; `tabBlockAfterPayment`

**Files:**
- Modify: `src/lib/tabs.js:37-66` and add after line 121
- Test: `src/lib/tabs.test.js`

`settle_tab` returns only the new balance, so the till cannot know from the answer whether a block lifted. Rather than guess from a cached `tab_block_auto` (which an old cached row will not have), `tabBlockAfterPayment` asks the database what the tab is *now*. It reads only `tab_blocked` and `tab_balance`, columns production already has, so it works whether or not the migration has landed.

Two things about that read, both from the code:

- **It must not be the same request as `isTabBlocked`'s.** The till's service worker serves every Supabase GET `NetworkFirst` with a 5-second timeout from `supabase-cache` (`vite.config.js` lines 33-38), keyed by URL. `isTabBlocked` (`src/lib/tabs.js` lines 109-121) requests `members?select=tab_blocked&id=eq.<id>` before every tab sale, so a refused sale leaves `tab_blocked: true` cached under that URL. If this function asked the identical question and the network was slow or dropped, the stale answer would come back and staff would be told an automatic block "is still blocked" when it has lifted. Selecting `tab_blocked, tab_balance` makes it a different URL, so that cached answer can never be served for it. (`tab_balance` is not used; it is there to make the request distinct.)
- **It must not hold anything up.** It runs after the money is recorded and before the receipt prints, the drawer opens (Task 12) or the round is rung (Task 13). "Never throws" does not cover a request that simply stalls, so the wait is capped at 3 seconds; after that the answer is `null` (no toast) and everything carries on.

- [ ] **Step 1: Write the failing tests**

In `src/lib/tabs.test.js`:

(a) Add `tabBlockAfterPayment` to the import from `./tabs` (lines 9-13), so it reads:

```js
import {
  canUnblockTabs,
  fetchOpenTabs, fetchTabOrders, adjustTabBalance, removeOrderFromTab, applyTabDelta,
  tabStanding, fetchTabAges, setTabBlocked, isTabBlocked, TAB_OVERDUE_DAYS, tabBlockAfterPayment,
} from './tabs'
```

(b) Replace the first test in `describe('fetchOpenTabs', ...)` (lines 18-32, "returns members with tab_balance > 0 ordered by balance desc") with these two:

```js
  it('asks for tabs with money owing OR blocked, ordered by balance desc', async () => {
    const members = [
      { id: 'm1', name: 'Alice', tab_balance: 15.50, membership_number: 'M0001' },
      { id: 'm2', name: 'Bob', tab_balance: 8.00, membership_number: 'M0002' },
    ]
    supabase.__configure({ members: { data: members } })

    const result = await fetchOpenTabs()
    const chain = supabase.__chain('members')
    expect(supabase.from).toHaveBeenCalledWith('members')
    expect(chain.or).toHaveBeenCalledWith('tab_balance.gt.0,tab_blocked.eq.true')
    expect(chain.gt).not.toHaveBeenCalled()
    expect(chain.order).toHaveBeenCalledWith('tab_balance', { ascending: false })
    expect(result.map(m => m.id)).toEqual(['m1', 'm2'])
    expect(result[0]).toMatchObject({ name: 'Alice', tab_balance: 15.50 })
  })

  it('keeps a blocked tab that has been paid off, and says which blocks are automatic', async () => {
    supabase.__configure({
      members: {
        data: [
          { id: 'm1', name: 'Alice', tab_balance: 15.50, tab_blocked: true, tab_block_auto: true },
          { id: 'm2', name: 'Bob', tab_balance: 0, tab_blocked: true, tab_block_auto: false },
          { id: 'm3', name: 'Cara', tab_balance: 4.00 },
        ],
      },
    })

    const result = await fetchOpenTabs()
    expect(result.map(m => m.id)).toEqual(['m1', 'm2', 'm3'])
    expect(result[0]).toMatchObject({ tab_blocked: true, tab_block_auto: true })
    expect(result[1]).toMatchObject({ tab_balance: 0, tab_blocked: true, tab_block_auto: false })
    // A database without the column yet: never undefined.
    expect(result[2]).toMatchObject({ tab_blocked: false, tab_block_auto: false })
  })
```

(c) Add this `describe` after `describe('isTabBlocked', ...)` (which ends at line 395):

```js
describe('tabBlockAfterPayment', () => {
  const blocked = { id: 'm1', name: 'Alice', tab_blocked: true }

  it('says the block lifted when the database no longer has the tab blocked', async () => {
    supabase.__configure({ members: { data: { tab_blocked: false } } })
    expect(await tabBlockAfterPayment(blocked, 0)).toBe('lifted')
    const chain = supabase.__chain('members')
    // NOT the bare 'tab_blocked' isTabBlocked asks for: the service worker
    // caches Supabase GETs by URL, and a stale answer to that request must
    // never be served for this one.
    expect(chain.select).toHaveBeenCalledWith('tab_blocked, tab_balance')
    expect(chain.eq).toHaveBeenCalledWith('id', 'm1')
  })

  it('says the tab is still blocked when a block set by staff remains', async () => {
    supabase.__configure({ members: { data: { tab_blocked: true } } })
    expect(await tabBlockAfterPayment(blocked, 0)).toBe('still_blocked')
  })

  it('has nothing to say, and asks nothing, when the tab was not blocked', async () => {
    expect(await tabBlockAfterPayment({ id: 'm1', tab_blocked: false }, 0)).toBeNull()
    expect(await tabBlockAfterPayment(null, 0)).toBeNull()
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('has nothing to say after a part payment, or when the new balance is unknown', async () => {
    expect(await tabBlockAfterPayment(blocked, 12.5)).toBeNull()
    expect(await tabBlockAfterPayment(blocked, undefined)).toBeNull()
    expect(await tabBlockAfterPayment(blocked, NaN)).toBeNull()
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('says nothing rather than guess when the lookup fails', async () => {
    supabase.__configure({ members: { data: null, error: { message: 'offline' } } })
    expect(await tabBlockAfterPayment(blocked, 0)).toBeNull()
  })

  it('gives up rather than hold up the receipt when the lookup stalls', async () => {
    vi.useFakeTimers()
    try {
      // A request that never answers.
      supabase.from.mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => new Promise(() => {}) }) }) })
      const answer = tabBlockAfterPayment(blocked, 0)
      await vi.advanceTimersByTimeAsync(3000)
      expect(await answer).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})
```

(`supabase.from` is a `vi.fn` in `src/test/supabaseQueryMock.js`, so `mockReturnValueOnce` works on it; `vi` is already imported on line 2.)

- [ ] **Step 2: Run them**

```bash
npm test -- --run src/lib/tabs.test.js
```

Expected: FAIL. The two `fetchOpenTabs` tests fail (`expected "spy" to be called with arguments: [ 'tab_balance.gt.0,tab_blocked.eq.true' ]`), and the six `tabBlockAfterPayment` tests fail with `tabBlockAfterPayment is not a function`.

- [ ] **Step 3: Change `fetchOpenTabs`**

In `src/lib/tabs.js`, replace lines 37-66 (the comment above `fetchOpenTabs` through the end of the function) with:

```js
// Tab state is stored as a denormalized `tab_balance` column on the `members` table.
// A positive balance means the member has an open tab. Each tab is returned
// with how long it has gone unpaid (`days`, `overdue`), whether it is
// blocked (`tab_blocked`) and whether that block is automatic
// (`tab_block_auto`: it lifts itself when the tab is paid in full).
//
// Blocked members with NOTHING owing are listed too. An automatic block
// has lifted by then, so these are blocks set by staff on a tab that has
// since been paid off: the list of tabs waiting for Admin or Nikki.
export async function fetchOpenTabs() {
  // Named columns (never the PIN hash); falls back to '*' on a database
  // that hasn't had a listed column added yet, so the Tabs page still loads.
  const { data, error } = await selectMembers(columns => supabase
    .from('members')
    .select(columns)
    .or('tab_balance.gt.0,tab_blocked.eq.true')
    .order('tab_balance', { ascending: false }))
  if (error) throw error
  const tabs = data ?? []
  if (tabs.length === 0) return tabs

  // The ages are a nice-to-have on top of the list: if the lookup fails the
  // Tabs page must still load so staff can settle.
  let ages = {}
  try {
    ages = await fetchTabAges()
  } catch (err) {
    console.error('Failed to load tab ages:', err)
  }
  return tabs.map(m => ({
    ...m,
    tab_blocked: !!m.tab_blocked,
    tab_block_auto: !!m.tab_block_auto,
    ...(ages[m.id] ?? { unpaid_since: null, last_paid_at: null, days: null, overdue: false }),
  }))
}
```

- [ ] **Step 4: Add `tabBlockAfterPayment`**

In `src/lib/tabs.js`, directly after the closing brace of `isTabBlocked` (line 121), add:

```js

// After a payment on a BLOCKED tab that brought it to zero: what became of
// the block? An automatic block lifts itself in the database
// (members_tab_auto_unblock); one set by staff stays until Admin or Nikki
// lifts it. settle_tab only returns the new balance, so this asks.
//
//   'lifted'         the tab is no longer blocked
//   'still_blocked'  paid in full, and still blocked
//   null             nothing to say: the tab was not blocked, money is
//                    still owing, or the answer could not be had
//
// Never throws and never waits long: the payment has already been taken,
// and neither a failed lookup nor a stalled one may get in the way of the
// receipt, the cash drawer or the round. Messages for the two answers are
// TAB_BLOCK_NOTICES in lib/tabBlock.js.
//
// The select is 'tab_blocked, tab_balance' ON PURPOSE, although only
// tab_blocked is read. The service worker caches Supabase GETs by URL
// (NetworkFirst, vite.config.js), and isTabBlocked above asks for
// 'tab_blocked' alone before every tab sale. Asking the identical question
// here could be answered, on a slow connection, with "blocked" cached from
// before the payment. A different column list is a different URL.
export async function tabBlockAfterPayment(member, newBalance) {
  if (!member?.tab_blocked || !(Number(newBalance) <= 0)) return null
  const lookup = (async () => {
    try {
      const { data, error } = await supabase
        .from('members')
        .select('tab_blocked, tab_balance')
        .eq('id', member.id)
        .single()
      if (error || !data) return null
      return data.tab_blocked ? 'still_blocked' : 'lifted'
    } catch {
      return null
    }
  })()
  let timer
  const giveUp = new Promise(resolve => { timer = setTimeout(() => resolve(null), BLOCK_LOOKUP_MS) })
  try {
    return await Promise.race([lookup, giveUp])
  } finally {
    clearTimeout(timer)
  }
}
```

Then add the constant with the file's other constants, directly after `export const TAB_OVERDUE_DAYS = 14`:

```js

// How long tabBlockAfterPayment waits for its answer. Long enough for a
// healthy connection, short enough that a stalled one does not hold up the
// drawer or the sale.
const BLOCK_LOOKUP_MS = 3000
```

- [ ] **Step 5: Run them**

```bash
npm test -- --run src/lib/tabs.test.js
```

Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add src/lib/tabs.js src/lib/tabs.test.js
git commit -m "$(cat <<'EOF'
feat: list paid-off blocked tabs; ask what became of a block after payment

The after-payment read is a different request from isTabBlocked's (the
service worker caches by URL) and gives up after 3 seconds.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 10: Tabs page

**Files:**
- Modify: `src/pages/TabsPage.jsx`
- Test: `src/pages/TabsPage.test.jsx`

What on this page assumed every row owes money, and what changes:

| Today | Line | Change |
|---|---|---|
| A row is dropped when its balance reaches zero (settle, adjust, remove drink) | 78, 87, 102 | Kept while it is still blocked; an automatic block is treated as lifted at zero (the database does the same) |
| Every row has a Settle button | 317-323 | Only rows with money owing |
| Print sends every row | 147, 150 | Only rows with money owing |
| Tag always reads "Tab blocked" | 297-302 | Automatic wording, or "Blocked — paid in full" at zero |
| Unblock leaves the row in place | 126 | A paid-off row leaves the list once unblocked |

`TabsPage.test.jsx` mocks `../lib/tabs` wholesale; `autoBlockLabel` comes from `../lib/tabBlock`, which is not mocked, so the existing mock needs no change.

- [ ] **Step 1: Write the failing tests**

Append to `src/pages/TabsPage.test.jsx` (after the last `describe`):

```jsx
describe('TabsPage automatic blocks and paid-off blocked tabs', () => {
  const tabs = [
    { id: 'm1', name: 'Alice', tab_balance: 15.50, membership_number: 'M0001', days: 3, overdue: false, last_paid_at: null,
      tab_blocked: true, tab_block_auto: true, tab_blocked_at: '2026-12-10T06:10:00.000Z' },
    { id: 'm2', name: 'Bob', tab_balance: 8.00, membership_number: 'M0002', days: 2, overdue: false, last_paid_at: null,
      tab_blocked: true, tab_block_auto: false, tab_blocked_at: '2026-12-01T20:00:00.000Z' },
    { id: 'm3', name: 'Cara', tab_balance: 0, membership_number: 'M0003', days: null, overdue: false, last_paid_at: null,
      tab_blocked: true, tab_block_auto: false, tab_blocked_at: '2026-12-02T20:00:00.000Z' },
  ]

  beforeEach(() => {
    fetchOpenTabs.mockResolvedValue(tabs)
    setTabBlocked.mockResolvedValue(undefined)
    canUnblockTabs.mockResolvedValue(true)
  })

  it('words an automatic block, a manual block and a paid-off block differently', async () => {
    render(<TabsPage />)
    await waitFor(() => screen.getByText('Alice'))
    expect(screen.getByText('Blocked automatically on 10 Dec — lifts when the tab is paid')).toBeInTheDocument()
    expect(screen.getByText('Tab blocked')).toBeInTheDocument()
    expect(screen.getByText('Blocked — paid in full')).toBeInTheDocument()
  })

  it('offers Settle only where money is owed', async () => {
    render(<TabsPage />)
    await waitFor(() => screen.getByText('Cara'))
    expect(screen.getByRole('button', { name: 'Settle tab for Alice' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Settle tab for Bob' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Settle tab for Cara' })).not.toBeInTheDocument()
  })

  it('drops an automatically blocked tab once it is paid in full', async () => {
    render(<TabsPage />)
    await waitFor(() => screen.getByText('Alice'))
    fireEvent.click(screen.getByRole('button', { name: 'Settle tab for Alice' }))
    fireEvent.click(screen.getByText('Confirm Settle Full'))
    await waitFor(() => expect(screen.queryByText('Alice')).not.toBeInTheDocument())
    expect(screen.getByText('Bob')).toBeInTheDocument()
  })

  it('keeps a tab staff blocked on the list after it is paid in full', async () => {
    render(<TabsPage />)
    await waitFor(() => screen.getByText('Bob'))
    fireEvent.click(screen.getByRole('button', { name: 'Settle tab for Bob' }))
    fireEvent.click(screen.getByText('Confirm Settle Full'))
    await waitFor(() => expect(screen.getAllByText('Blocked — paid in full')).toHaveLength(2))
    expect(screen.getByText('Bob')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Settle tab for Bob' })).not.toBeInTheDocument()
  })

  it('takes a paid-off tab off the list once Admin or Nikki unblocks it', async () => {
    render(<TabsPage />)
    await waitFor(() => screen.getByText('Cara'))
    fireEvent.click(screen.getByText('Cara'))
    fireEvent.click(await screen.findByRole('button', { name: 'Unblock tab for Cara' }))
    await waitFor(() => expect(screen.queryByText('Cara')).not.toBeInTheDocument())
    expect(setTabBlocked).toHaveBeenCalledWith('m3', false, undefined)
  })

  it('prints only the tabs with money owing', async () => {
    render(<TabsPage />)
    await waitFor(() => screen.getByRole('button', { name: /print tabs/i }))
    fireEvent.click(screen.getByRole('button', { name: /print tabs/i }))
    await waitFor(() => expect(printTabsList).toHaveBeenCalledTimes(1))
    expect(printTabsList.mock.calls[0][0].map(m => m.id)).toEqual(['m1', 'm2'])
    expect(eventsOfType('tab.summary_printed')[0][1]).toMatchObject({ tabs: 2, total: 23.5 })
  })
})
```

- [ ] **Step 2: Run them**

```bash
npm test -- --run src/pages/TabsPage.test.jsx
```

Expected: the six new tests fail (the first with `Unable to find an element with the text: Blocked automatically on 10 Dec — lifts when the tab is paid`); every existing test still passes.

- [ ] **Step 3: Import the helper and add the row rules**

In `src/pages/TabsPage.jsx`, after line 14 (`import BlurredAmount from '../components/ui/BlurredAmount'`) add:

```jsx
import { autoBlockLabel } from '../lib/tabBlock'

const owes = m => Number(m.tab_balance) > 0

// A row stays on the page while money is owed OR the tab is blocked: a tab
// staff blocked by hand and since paid off waits here for Admin or Nikki.
const stillListed = m => owes(m) || !!m.tab_blocked

// The row after its balance changed. An automatic block lifts itself in
// the database the moment the balance reaches zero
// (members_tab_auto_unblock), so the row is shown the same way.
function withBalance(m, balance) {
  const lifted = m.tab_blocked && m.tab_block_auto && balance <= 0
  return { ...m, tab_balance: balance, ...(lifted ? { tab_blocked: false, tab_block_auto: false } : {}) }
}
```

- [ ] **Step 4: Use them where a balance changes**

Replace `handleSettled` and `handleAdjusted` (lines 69-88) with:

```jsx
  function handleSettled(memberId, amountPaid) {
    setSettlingMember(null)
    // A settle can be partial, so decrement rather than assume the tab is
    // cleared. A cleared tab leaves the list unless it is still blocked.
    setTabs(prev => prev.map(m =>
      m.id === memberId ? withBalance(m, Math.max(0, Number(m.tab_balance) - amountPaid)) : m
    ).filter(stillListed))
  }

  function handleAdjusted(member, delta) {
    setAdjustingMember(null)
    setTabs(prev => prev.map(m =>
      m.id === member.id ? withBalance(m, Math.max(0, Number(m.tab_balance) + delta)) : m
    ).filter(stillListed))
  }
```

In `handleRemoveOrder`, replace lines 98-102:

```jsx
      setTabs(prev => prev.map(m =>
        m.id === member.id
          ? { ...m, tab_balance: Math.max(0, Number(m.tab_balance) - order.total_amount) }
          : m
      ).filter(m => Number(m.tab_balance) > 0))
```

with:

```jsx
      setTabs(prev => prev.map(m =>
        m.id === member.id ? withBalance(m, Math.max(0, Number(m.tab_balance) - order.total_amount)) : m
      ).filter(stillListed))
```

In `handleToggleBlock`, replace line 126:

```jsx
      setTabs(prev => prev.map(m => m.id === member.id ? { ...m, tab_blocked: blocked } : m))
```

with:

```jsx
      // A block set or lifted here is never automatic. A paid-off tab
      // leaves the list once it is unblocked.
      setTabs(prev => prev
        .map(m => m.id === member.id ? { ...m, tab_blocked: blocked, tab_block_auto: false } : m)
        .filter(stillListed))
```

- [ ] **Step 5: Print only what is owed**

In `handlePrint`, replace lines 147-151:

```jsx
      await printTabsList(tabs)
      // Every member's debt on paper. (No printer IP = nothing was printed.)
      if (getPrinterIp()) {
        logEvent('tab.summary_printed', { tabs: tabs.length, total: Number(total.toFixed(2)) })
      }
```

with:

```jsx
      // Paid-off blocked tabs are on screen for Admin or Nikki, not on the list of debts.
      const owing = tabs.filter(owes)
      await printTabsList(owing)
      // Every member's debt on paper. (No printer IP = nothing was printed.)
      if (getPrinterIp()) {
        logEvent('tab.summary_printed', { tabs: owing.length, total: Number(total.toFixed(2)) })
      }
```

- [ ] **Step 6: Wording and the Settle button**

Replace the blocked tag (lines 297-302):

```jsx
                            {member.tab_blocked && (
                              <span className="ui-tag ui-tag-bad">
                                <Lock size={14} aria-hidden="true" />
                                Tab blocked
                              </span>
                            )}
```

with:

```jsx
                            {member.tab_blocked && (
                              <span className="ui-tag ui-tag-bad">
                                <Lock size={14} aria-hidden="true" />
                                {autoBlockLabel(member) ?? (owes(member) ? 'Tab blocked' : 'Blocked — paid in full')}
                              </span>
                            )}
```

Replace the Settle button (lines 317-323):

```jsx
                      <button
                        onClick={() => setSettlingMember(member)}
                        aria-label={`Settle tab for ${member.name}`}
                        className="ui-btn ui-btn-pay ui-btn-lg shrink-0 min-w-[120px]"
                      >
                        Settle
                      </button>
```

with:

```jsx
                      {owes(member) && (
                        <button
                          onClick={() => setSettlingMember(member)}
                          aria-label={`Settle tab for ${member.name}`}
                          className="ui-btn ui-btn-pay ui-btn-lg shrink-0 min-w-[120px]"
                        >
                          Settle
                        </button>
                      )}
```

- [ ] **Step 7: Run them**

```bash
npm test -- --run src/pages/TabsPage.test.jsx
```

Expected: all pass, the existing ones included ("removes member from list after a FULL settle" and "prints the current tabs when Print is clicked" exercise the changed lines with unblocked tabs).

- [ ] **Step 8: Commit**

```bash
git add src/pages/TabsPage.jsx src/pages/TabsPage.test.jsx
git commit -m "$(cat <<'EOF'
feat: Tabs page shows automatic blocks and blocked tabs paid in full

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 11: Member profile wording

**Files:**
- Modify: `src/components/members/MemberProfile.jsx:4, 206-211`
- Test: `src/components/members/MemberProfile.test.jsx`

- [ ] **Step 1: Write the failing test**

Append to `src/components/members/MemberProfile.test.jsx`:

```jsx
describe('MemberProfile — tab block wording', () => {
  beforeEach(() => vi.clearAllMocks())

  it('says an automatic block lifts when the tab is paid', () => {
    renderProfile({
      id: 'mem-2', name: 'Alice', membership_number: '7', tab_balance: '12.50',
      tab_blocked: true, tab_block_auto: true, tab_blocked_at: '2026-12-10T06:10:00.000Z',
    })
    expect(screen.getByText('Blocked automatically on 10 Dec — lifts when the tab is paid')).toBeInTheDocument()
    expect(screen.queryByText('Tab blocked — cash or card only')).not.toBeInTheDocument()
  })

  it('words a block set by staff as before', () => {
    renderProfile({
      id: 'mem-3', name: 'Bob', membership_number: '8', tab_balance: '8.00',
      tab_blocked: true, tab_block_auto: false, tab_blocked_at: '2026-12-01T20:00:00.000Z',
    })
    expect(screen.getByText('Tab blocked — cash or card only')).toBeInTheDocument()
  })
})
```

- [ ] **Step 2: Run it**

```bash
npm test -- --run src/components/members/MemberProfile.test.jsx
```

Expected: the first new test fails (`Unable to find an element with the text: Blocked automatically on 10 Dec — lifts when the tab is paid`); the second passes already.

- [ ] **Step 3: Change the wording**

In `src/components/members/MemberProfile.jsx`, after line 4 (`import { setTabBlocked } from '../../lib/tabs'`) add:

```jsx
import { autoBlockLabel } from '../../lib/tabBlock'
```

Replace lines 206-211:

```jsx
              {tabBlocked && (
                <p className="text-red-300 text-sm font-semibold mt-1 flex items-center gap-1.5">
                  <Lock size={14} className="shrink-0" aria-hidden="true" />
                  Tab blocked — cash or card only
                </p>
              )}
```

with:

```jsx
              {tabBlocked && (
                <p className="text-red-300 text-sm font-semibold mt-1 flex items-center gap-1.5">
                  <Lock size={14} className="shrink-0" aria-hidden="true" />
                  {autoBlockLabel(member) ?? 'Tab blocked — cash or card only'}
                </p>
              )}
```

(`tabBlocked` is the component's own copy of the flag, flipped when staff press Block or Unblock here. A block set from this screen is manual, and `member.tab_block_auto` is false for it, so the manual wording shows.)

- [ ] **Step 4: Run it**

```bash
npm test -- --run src/components/members/MemberProfile.test.jsx
```

Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/components/members/MemberProfile.jsx src/components/members/MemberProfile.test.jsx
git commit -m "$(cat <<'EOF'
feat: member profile says when a tab block is automatic

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 12: Toast after a payment in the Settle Tab modal

**Files:**
- Modify: `src/components/members/SettleTabModal.jsx:3, 113-123`
- Test: `src/components/members/SettleTabModal.test.jsx`

A tab payment completes in exactly two places. This is the first: `SettleTabModal.doSettle`, used for both **Full balance** and **Part payment**, from the Tabs page and from the member profile. The second ("one more and settle", full or part) is `TillPage.handleSettleAndPay`, Task 13.

`onSettled` keeps being called with the amount alone: existing tests assert `toHaveBeenCalledWith(70.7)`, and the Tabs page works out what happened to the row itself (Task 10).

- [ ] **Step 1: Mock the new dependency and write the failing tests**

In `src/components/members/SettleTabModal.test.jsx`:

(a) Replace the hoisted block (lines 7-11):

```js
const { mockSettleTab, mockPrintReceipt, mockAddToast } = vi.hoisted(() => ({
  mockSettleTab: vi.fn(),
  mockPrintReceipt: vi.fn(),
  mockAddToast: vi.fn(),
}))
```

with:

```js
const { mockSettleTab, mockPrintReceipt, mockAddToast, mockBlockAfterPayment } = vi.hoisted(() => ({
  mockSettleTab: vi.fn(),
  mockPrintReceipt: vi.fn(),
  mockAddToast: vi.fn(),
  mockBlockAfterPayment: vi.fn(),
}))

// lib/tabs talks to the database; the modal only needs this one answer.
vi.mock('../../lib/tabs', () => ({
  tabBlockAfterPayment: mockBlockAfterPayment,
}))
```

(b) In the top-level `beforeEach` (line 63), add one line after `mockPrintReceipt.mockResolvedValue(undefined)`:

```js
  mockBlockAfterPayment.mockResolvedValue(null)
```

(c) Append this `describe` at the end of the file:

```jsx
describe('SettleTabModal — paying off a blocked tab', () => {
  const AUTO_BLOCKED = { ...MEMBER, tab_blocked: true, tab_block_auto: true }
  const STAFF_BLOCKED = { ...MEMBER, tab_blocked: true, tab_block_auto: false }

  it('tells staff when the payment lifted an automatic block', async () => {
    mockSettleTab.mockResolvedValue(0)
    mockBlockAfterPayment.mockResolvedValue('lifted')
    const onSettled = vi.fn()
    renderModal({ member: AUTO_BLOCKED, onSettled })
    chooseFull()
    fireEvent.click(screen.getByRole('button', { name: /settle by card/i }))
    await waitFor(() => expect(onSettled).toHaveBeenCalledWith(70.7))
    expect(mockBlockAfterPayment).toHaveBeenCalledWith(AUTO_BLOCKED, 0)
    expect(mockAddToast).toHaveBeenCalledWith('Tab paid — block lifted', 'success')
  })

  it('warns that a tab staff blocked is still blocked after it is paid in full', async () => {
    mockSettleTab.mockResolvedValue(0)
    mockBlockAfterPayment.mockResolvedValue('still_blocked')
    const onSettled = vi.fn()
    renderModal({ member: STAFF_BLOCKED, onSettled })
    chooseFull()
    fireEvent.click(screen.getByRole('button', { name: /settle by card/i }))
    await waitFor(() => expect(onSettled).toHaveBeenCalledWith(70.7))
    expect(mockAddToast).toHaveBeenCalledWith(
      'Paid in full — tab is still blocked. Admin or Nikki can unblock it.', 'error')
  })

  it('passes a part payment\'s new balance on, and says nothing when there is nothing to say', async () => {
    mockSettleTab.mockResolvedValue(50.7)
    const onSettled = vi.fn()
    renderModal({ member: AUTO_BLOCKED, onSettled })
    choosePartial()
    fireEvent.change(screen.getByLabelText(/amount handed over/i), { target: { value: '20' } })
    fireEvent.click(screen.getByRole('button', { name: /settle by card/i }))
    await waitFor(() => expect(onSettled).toHaveBeenCalledWith(20))
    expect(mockBlockAfterPayment).toHaveBeenCalledWith(AUTO_BLOCKED, 50.7)
    expect(mockAddToast).not.toHaveBeenCalled()
  })

  it('does not ask about the block when the payment failed', async () => {
    mockSettleTab.mockRejectedValue(new Error('network down'))
    renderModal({ member: AUTO_BLOCKED })
    chooseFull()
    fireEvent.click(screen.getByRole('button', { name: /settle by card/i }))
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('network down'))
    expect(mockBlockAfterPayment).not.toHaveBeenCalled()
  })
})
```

- [ ] **Step 2: Run them**

```bash
npm test -- --run src/components/members/SettleTabModal.test.jsx
```

Expected: the first three new tests fail (`expected "spy" to be called with arguments: [ { id: 'mem-1', ... }, 0 ]`, number of calls: 0); the fourth and every existing test pass.

- [ ] **Step 3: Announce what became of the block**

In `src/components/members/SettleTabModal.jsx`, after line 3 (`import { settleTab } from '../../lib/members'`) add:

```jsx
import { tabBlockAfterPayment } from '../../lib/tabs'
import { TAB_BLOCK_NOTICES } from '../../lib/tabBlock'
```

Replace the start of `doSettle` (lines 113-123):

```jsx
  async function doSettle(val, paymentMethod) {
    setSettling(true)
    setError(null)
    try {
      await settleTab(member.id, val, paymentMethod, useSessionStore.getState().activeStaff?.id)
    } catch (err) {
      setError(err.message ?? 'Failed to settle tab. Please try again.')
      setSettling(false)
      setCashAmount(null)
      return
    }
```

with:

```jsx
  async function doSettle(val, paymentMethod) {
    setSettling(true)
    setError(null)
    let newBalance
    try {
      newBalance = await settleTab(member.id, val, paymentMethod, useSessionStore.getState().activeStaff?.id)
    } catch (err) {
      setError(err.message ?? 'Failed to settle tab. Please try again.')
      setSettling(false)
      setCashAmount(null)
      return
    }

    // A blocked tab this payment cleared: an automatic block has just
    // lifted itself; one set by staff has not, and the customer who has
    // just paid needs telling. Never throws and waits at most 3 seconds
    // (null = nothing to say), so it cannot hold up the receipt and the
    // cash drawer below.
    const blockOutcome = await tabBlockAfterPayment(member, newBalance)
    if (blockOutcome) {
      const notice = TAB_BLOCK_NOTICES[blockOutcome]
      useToastStore.getState().addToast(notice.message, notice.type)
    }
```

(The rest of `doSettle`, the receipt and `onSettled(val)`, is unchanged.)

- [ ] **Step 4: Run them**

```bash
npm test -- --run src/components/members/SettleTabModal.test.jsx
```

Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/components/members/SettleTabModal.jsx src/components/members/SettleTabModal.test.jsx
git commit -m "$(cat <<'EOF'
feat: say whether a block lifted when a blocked tab is paid off

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 13: The same toast for "one more and settle", and a block that lifted somewhere else

**Files:**
- Modify: `src/pages/TillPage.jsx:8, 124-126, 261-274`, and add an effect after line 144
- Test: `src/pages/TillPage.test.jsx`

Three changes to the till page, all about the member on the sale:

1. **One more and settle** says what became of the block, like the Settle Tab modal (Task 12).
2. **A block that lifted somewhere else stops being enforced here.** Before this change a block could only be lifted by Admin or Nikki, so a cached `tab_blocked: true` was safe to trust. Now a block can lift without this till doing anything (paid on the Tabs page, in the members' app, on the other till), and the till never re-reads it:
   - `OrderPanel.jsx` line 72 disables Tab from `activeMember.tab_blocked`;
   - `handleCheckout` (line 170) short-circuits on the cached flag *before* it asks `isTabBlocked`;
   - `activeMember` lives in the global `tillStore`, which survives leaving the Till page (`App.jsx` unmounts `TillPage` on `/tabs`; the store stays), and a parked order brings its old snapshot back (`tillStore.js` line 352);
   - the only refresh today is in `handleSameAgain` (lines 341-356).

   So on the 10th: staff put a member on a sale (toast "tab is blocked"), settle on the Tabs page (toast "Tab paid — block lifted"), come back to the till, and Tab is still greyed out with "Take cash or card for this sale". The fix is one effect: whenever a **blocked** member is on the sale (just added, brought back from a parked order, or still there when the page reopens), ask the database once whether the block still holds. `OrderPanel` needs no change: it reads the same store.
3. **The toast when a blocked member is put on a sale says when the block is automatic**, so staff at the bar can tell "pay it off and you're fine" from "see Nikki". (Beyond the spec's wording list; see the note under File Structure.)

- [ ] **Step 1: Mock the new dependency and write the failing tests**

In `src/pages/TillPage.test.jsx`:

(a) Replace the `../lib/tabs` mock (lines 20-23):

```js
vi.mock('../lib/tabs', () => ({
  fetchTabAges: vi.fn().mockResolvedValue({}),
  isTabBlocked: vi.fn().mockResolvedValue(false),
}))
```

with:

```js
vi.mock('../lib/tabs', () => ({
  fetchTabAges: vi.fn().mockResolvedValue({}),
  isTabBlocked: vi.fn().mockResolvedValue(false),
  tabBlockAfterPayment: vi.fn().mockResolvedValue(null),
}))
```

(b) Replace line 8:

```js
import { settleTab } from '../lib/members'
```

with:

```js
import { findMemberByNumber, settleTab } from '../lib/members'
import { tabBlockAfterPayment } from '../lib/tabs'
```

(`findMemberByNumber` is already in the file's `../lib/members` mock, lines 32-35, answering `null`.)

(c) In the top-level `beforeEach` (line 98), add one line after `getPrinterIp.mockReturnValue('192.168.1.100')`:

```js
  tabBlockAfterPayment.mockResolvedValue(null)
```

This matters: `vi.clearAllMocks()` on the line above clears calls but **keeps implementations** (which is why that `beforeEach` re-arms `saveOrder`, `printReceipt` and `getPrinterIp` every time). Without this line, the `'still_blocked'` answer set in a test below would leak into every later test in the file, and PR B adds tests to this file.

(d) Inside `describe('TillPage — one more and settle', ...)`, after the test "a part payment leaves the rest on the tab", add:

```jsx
  it('says so when the payment lifts an automatic block', async () => {
    settleTab.mockResolvedValue(0)
    tabBlockAfterPayment.mockResolvedValue('lifted')
    const blocked = { ...alice, tab_blocked: true, tab_block_auto: true }
    renderTill({ activeMember: blocked })
    await settleAndPay()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(tabBlockAfterPayment).toHaveBeenCalledWith(blocked, 0)
    expect(useToastStore.getState().toasts.some(t => t.message === 'Tab paid — block lifted' && t.type === 'success')).toBe(true)
    // The member on the sale is no longer shown as blocked.
    expect(useTillStore.getState().lastSale.member).toMatchObject({ tab_balance: 0, tab_blocked: false, tab_block_auto: false })
  })

  it('warns when a tab staff blocked is paid in full and still blocked', async () => {
    settleTab.mockResolvedValue(0)
    tabBlockAfterPayment.mockResolvedValue('still_blocked')
    renderTill({ activeMember: { ...alice, tab_blocked: true, tab_block_auto: false } })
    await settleAndPay()
    await waitFor(() => expect(useTillStore.getState().orderItems).toEqual([]))
    expect(useToastStore.getState().toasts.some(
      t => t.message === 'Paid in full — tab is still blocked. Admin or Nikki can unblock it.' && t.type === 'error')).toBe(true)
    expect(useTillStore.getState().lastSale.member).toMatchObject({ tab_blocked: true })
  })

  it('does not ask about the block when the tab could not be settled', async () => {
    settleTab.mockRejectedValue(new Error('network down'))
    renderTill({ activeMember: { ...alice, tab_blocked: true, tab_block_auto: true } })
    await settleAndPay()
    expect(globalThis.settleError?.message).toBe('network down')
    expect(tabBlockAfterPayment).not.toHaveBeenCalled()
  })
```

(In these three the member has a `membership_number`, so the refresh added in Step 4 also runs; `findMemberByNumber` answers `null` by default, which the refresh ignores.)

(e) Directly after the closing `})` of `describe('TillPage — blocked tab', ...)` (line 233), add:

```jsx
describe('TillPage — a block that lifted somewhere else', () => {
  const blocked = { id: 'm1', name: 'Alice', membership_number: 'M0001', tab_balance: 0, tab_blocked: true, tab_block_auto: true }

  it('stops refusing the tab once the database says the block has lifted', async () => {
    findMemberByNumber.mockResolvedValueOnce({ ...blocked, tab_blocked: false, tab_block_auto: false })
    renderTill({ activeMember: blocked })
    await waitFor(() => expect(useTillStore.getState().activeMember.tab_blocked).toBe(false))
    expect(findMemberByNumber).toHaveBeenCalledWith('M0001')
    expect(useToastStore.getState().toasts.some(
      t => t.message === "Alice's tab is no longer blocked" && t.type === 'success')).toBe(true)
  })

  it('leaves a member who is still blocked as they are', async () => {
    findMemberByNumber.mockResolvedValueOnce({ ...blocked })
    renderTill({ activeMember: blocked })
    await waitFor(() => expect(findMemberByNumber).toHaveBeenCalledWith('M0001'))
    expect(useTillStore.getState().activeMember).toBe(blocked)
    expect(useToastStore.getState().toasts.some(t => t.message === "Alice's tab is no longer blocked")).toBe(false)
  })

  it('does not ask about a member whose tab is not blocked', async () => {
    renderTill({ activeMember: { ...blocked, tab_blocked: false, tab_block_auto: false } })
    await act(async () => {})
    expect(findMemberByNumber).not.toHaveBeenCalled()
  })
})

describe('TillPage — putting a blocked member on a sale', () => {
  const messages = () => useToastStore.getState().toasts.map(t => t.message)

  it('says an automatic block lasts until the tab is paid in full', async () => {
    renderTill({ activeMember: { id: 'm1', name: 'Alice', tab_balance: 0, tab_blocked: true, tab_block_auto: true } })
    await waitFor(() => expect(messages()).toContain(
      "Alice's tab is blocked until it is paid in full — cash or card, or settle the tab"))
    expect(messages()).not.toContain("Alice's tab is blocked — cash or card only")
  })

  it('words a block set by staff as before', async () => {
    renderTill({ activeMember: { id: 'm1', name: 'Alice', tab_balance: 0, tab_blocked: true, tab_block_auto: false } })
    await waitFor(() => expect(messages()).toContain("Alice's tab is blocked — cash or card only"))
  })

  it('words a block as before when the row has no tab_block_auto (cached before the update)', async () => {
    renderTill({ activeMember: { id: 'm1', name: 'Alice', tab_balance: 0, tab_blocked: true } })
    await waitFor(() => expect(messages()).toContain("Alice's tab is blocked — cash or card only"))
  })
})
```

(`act` is already imported on line 2. The members in the second `describe` have no `membership_number`, so the refresh does not run for them, the same as `blockedMember` in the existing "blocked tab" tests.)

- [ ] **Step 2: Run them**

```bash
npm test -- --run src/pages/TillPage.test.jsx
```

Expected: five new tests fail and every existing test passes. Failing: "says so when the payment lifts an automatic block" and "warns when a tab staff blocked is paid in full and still blocked" (`expected "spy" to be called with arguments`, number of calls: 0); "stops refusing the tab once the database says the block has lifted" and "leaves a member who is still blocked as they are" (`findMemberByNumber` is never called, so `waitFor` times out); "says an automatic block lasts until the tab is paid in full" (the old wording is shown). The other four new tests pass already: they pin behaviour that must not change.

- [ ] **Step 3: Announce what became of the block after one more and settle**

Steps 3 to 5 quote line numbers as they are **before any edit in this task**; work from the quoted text, since each step moves the lines below it.

In `src/pages/TillPage.jsx`, replace line 8:

```jsx
import { fetchTabAges, isTabBlocked } from '../lib/tabs'
```

with:

```jsx
import { fetchTabAges, isTabBlocked, tabBlockAfterPayment } from '../lib/tabs'
import { TAB_BLOCK_NOTICES } from '../lib/tabBlock'
```

Replace `handleSettleAndPay` (lines 261-274):

```jsx
  const handleSettleAndPay = useCallback(async (paymentMethod, tabAmount) => {
    const member = useTillStore.getState().activeMember
    if (!member) throw new Error('No member on this sale')
    const newBalance = await settleTab(
      member.id, tabAmount, paymentMethod, useSessionStore.getState().activeStaff?.id,
    )
    if (useTillStore.getState().activeMember?.id === member.id) {
      useTillStore.setState({
        activeMember: { ...member, tab_balance: Number.isFinite(newBalance) ? newBalance : 0 },
        activeMemberTab: null,
      })
    }
    await handleCheckout(paymentMethod, { tabSettled: tabAmount })
  }, [handleCheckout])
```

with:

```jsx
  const handleSettleAndPay = useCallback(async (paymentMethod, tabAmount) => {
    const member = useTillStore.getState().activeMember
    if (!member) throw new Error('No member on this sale')
    const newBalance = await settleTab(
      member.id, tabAmount, paymentMethod, useSessionStore.getState().activeStaff?.id,
    )
    // A blocked tab this payment cleared: an automatic block has just
    // lifted itself; one set by staff has not. Never throws and waits at
    // most 3 seconds (null = nothing to say), so a dropped connection
    // cannot stop the round below being rung. Same notices as the Settle
    // Tab modal.
    const blockOutcome = await tabBlockAfterPayment(member, newBalance)
    if (blockOutcome) {
      const notice = TAB_BLOCK_NOTICES[blockOutcome]
      useToastStore.getState().addToast(notice.message, notice.type)
    }
    if (useTillStore.getState().activeMember?.id === member.id) {
      useTillStore.setState({
        activeMember: {
          ...member,
          tab_balance: Number.isFinite(newBalance) ? newBalance : 0,
          ...(blockOutcome === 'lifted' ? { tab_blocked: false, tab_block_auto: false } : {}),
        },
        activeMemberTab: null,
      })
    }
    await handleCheckout(paymentMethod, { tabSettled: tabAmount })
  }, [handleCheckout])
```

- [ ] **Step 4: Refresh a blocked member on the sale**

In `src/pages/TillPage.jsx`, find the effect that flags a member's tab standing. It begins at line 121 with the comment "Flag a member's tab standing the moment they're put on the sale" and ends at line 144:

```jsx
    return () => { cancelled = true }
    // Keyed on the id only: the member object is replaced on every lookup.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeMemberId])
```

Directly after that closing line (and before the comment "Look up what this member usually orders"), add:

```jsx

  // A block can now lift without this till doing it (paid on the Tabs page,
  // in the members' app, on the other till). The member on the order is a
  // snapshot, and a cached tab_blocked = true is trusted by the order panel
  // and by handleCheckout. So whenever a blocked member is on the sale
  // (just added, brought back from a parked order, or still here when this
  // page reopens) ask once whether the block still holds. Only ever
  // un-blocks: a member newly blocked elsewhere is caught by the live
  // check in handleCheckout, as before.
  useEffect(() => {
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
      .catch(err => console.error('Failed to refresh member:', err))
    return () => { cancelled = true }
    // Runs when the member on the sale changes (the id, as above) and when
    // the till comes back online. The member is read from the store inside,
    // so there is nothing for the hooks lint rule to object to here.
  }, [activeMemberId, isOnline])
```

Everything it uses is already in scope: `findMemberByNumber` is imported on line 11, `isOnline` comes from `useSyncStore()` on line 72, `activeMemberId` is declared on line 120. `findMemberByNumber` reads the live row when online (`src/lib/members.js` lines 102-115) and returns `null` on any error, which this ignores. It is the same refresh `handleSameAgain` already does.

- [ ] **Step 5: Say when the block is automatic**

In the same effect that Step 4 anchored on, replace lines 124-126:

```jsx
    if (activeMember.tab_blocked) {
      addToast(`${activeMember.name}'s tab is blocked — cash or card only`, 'error')
    }
```

with:

```jsx
    if (activeMember.tab_blocked) {
      addToast(activeMember.tab_block_auto
        ? `${activeMember.name}'s tab is blocked until it is paid in full — cash or card, or settle the tab`
        : `${activeMember.name}'s tab is blocked — cash or card only`, 'error')
    }
```

- [ ] **Step 6: Run them**

```bash
npm test -- --run src/pages/TillPage.test.jsx
```

Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add src/pages/TillPage.jsx src/pages/TillPage.test.jsx
git commit -m "$(cat <<'EOF'
feat: the till notices when a tab block has lifted

One more and settle says whether the block lifted. A blocked member on
the sale is re-read once, so a block lifted on the Tabs page, in the
members' app or on the other till stops greying out Tab. The toast for
an automatic block says it lasts until the tab is paid in full.

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 14: Audit log wording

**Files:**
- Modify: `src/lib/audit/describe.js:189-191, 1012-1040`
- Test: `src/lib/audit/describe.test.js`

What the database will actually write (so the tests below model real entries):

| What happened | `changed` on the `members` entry | `actor` / `via` |
|---|---|---|
| The job blocks a tab | `tab_block_auto, tab_blocked, tab_blocked_at` | `database` / `cron:tab-auto-block-dec-2026` |
| A payment at the till lifts an automatic block (Settle, part payment reaching zero, one more and settle) | `last_settled_at, tab_auto_unblocked_at, tab_balance, tab_block_auto, tab_blocked, tab_blocked_at` | `till` / `POST /rpc/settle_tab` |
| A card payment in the members' app lifts it (`supabase/functions/stripe-webhook/index.ts` line 106) | the same | `service` / `POST /rpc/record_tab_payment` |
| Staff adjust the tab to £0, or remove its last drink (`src/lib/tabs.js` `applyTabDelta`: both call the `adjust_tab_balance` RPC) | `tab_auto_unblocked_at, tab_balance, tab_block_auto, tab_blocked, tab_blocked_at` | `till` / `POST /rpc/adjust_tab_balance` |
| Nikki lifts an automatic block early | `tab_block_auto, tab_blocked, tab_blocked_at` | `till` / `POST /rpc/unblock_tab` |
| Undo puts the block back (its own entry) | `tab_auto_unblocked_at, tab_block_auto, tab_blocked, tab_blocked_at` | `till` / `POST /rpc/undo_tab_settlement` |

An entry's `new` holds only the columns that changed. So `new.tab_auto_unblocked_at` is present and non-null only on a self-lift, which is how it is told apart from Nikki's unblock.

A self-lift is not always a payment. The spec accepts that adjusting an automatically blocked tab to £0, or removing its last drink, lifts the block, on the grounds that both are audited with who did it. That only helps Nikki if the Log does not call them "paid in full". So the title depends on `via`: `settle_tab` and `record_tab_payment` are the only two functions that take money; anything else that reached zero gets its own wording.

- [ ] **Step 1: Write the failing tests**

In `src/lib/audit/describe.test.js`, directly after the test "describes a tab being blocked and unblocked in one plain sentence" (it ends at line 587), add:

```js
    it('describes the December job blocking a tab automatically', () => {
      const entry = row('members', 'update', {
        pk: MO, subject: 'Mo Member', actor: 'database', via: 'cron:tab-auto-block-dec-2026', severity: 2,
        till_id: null, staff_id: null, staff_name: null, staff_trust: 'none',
        changed: ['tab_block_auto', 'tab_blocked', 'tab_blocked_at'],
        old: { tab_block_auto: false, tab_blocked: false, tab_blocked_at: null },
        new: { tab_block_auto: true, tab_blocked: true, tab_blocked_at: '2026-12-10T06:10:00.000Z' },
        detail: { flags: ['outside_the_till'] },
      })
      const d = describeEntry(entry, { names })
      expect(d.title).toBe('Mo Member’s tab was blocked automatically')
      expect(d.lines).toEqual([
        'The till refuses to put more drinks on this tab (cash or card only). The block lifts by itself when the tab is paid in full',
      ])
      expect(d.category).toBe('tabs')
      expect(describeWho(entry, { names }).name).toBe('Automatic job')
    })

    it('describes an automatic block lifting itself when the tab is paid', () => {
      const entry = row('members', 'update', {
        pk: MO, subject: 'Mo Member', via: 'POST /rpc/settle_tab',
        changed: ['last_settled_at', 'tab_auto_unblocked_at', 'tab_balance', 'tab_block_auto', 'tab_blocked', 'tab_blocked_at'],
        old: {
          last_settled_at: null, tab_auto_unblocked_at: null, tab_balance: 12.5,
          tab_block_auto: true, tab_blocked: true, tab_blocked_at: '2026-12-10T06:10:00.000Z',
        },
        new: {
          last_settled_at: '2026-12-11T19:30:00.000Z', tab_auto_unblocked_at: '2026-12-11T19:30:00.000Z', tab_balance: 0,
          tab_block_auto: false, tab_blocked: false, tab_blocked_at: null,
        },
      })
      const d = describeEntry(entry, { names })
      expect(d.title).toBe('Mo Member’s tab unblocked itself — paid in full')
      expect(d.lines).toEqual([
        'Tab from £12.50 to £0.00',
        'It had been blocked automatically; drinks can go on this tab again',
      ])
      expect(d.category).toBe('tabs')
    })

    it('does not call an adjustment to zero a payment', () => {
      const entry = row('members', 'update', {
        pk: MO, subject: 'Mo Member', via: 'POST /rpc/adjust_tab_balance',
        changed: ['tab_auto_unblocked_at', 'tab_balance', 'tab_block_auto', 'tab_blocked', 'tab_blocked_at'],
        old: { tab_auto_unblocked_at: null, tab_balance: 5, tab_block_auto: true, tab_blocked: true, tab_blocked_at: '2026-12-10T06:10:00.000Z' },
        new: { tab_auto_unblocked_at: '2026-12-11T19:30:00.000Z', tab_balance: 0, tab_block_auto: false, tab_blocked: false, tab_blocked_at: null },
      })
      const d = describeEntry(entry, { names })
      expect(d.title).toBe('Mo Member’s tab unblocked itself — brought to £0 without a payment')
      expect(d.lines).toEqual([
        'Tab from £5.00 to £0.00',
        'It had been blocked automatically. The balance was adjusted or a drink was removed, not paid; drinks can go on this tab again',
      ])
      expect(d.category).toBe('tabs')
    })

    it('counts a card payment from the members’ app as paid in full', () => {
      const entry = row('members', 'update', {
        pk: MO, subject: 'Mo Member', actor: 'service', via: 'POST /rpc/record_tab_payment',
        till_id: null, staff_id: null, staff_name: null, staff_trust: 'none',
        changed: ['last_settled_at', 'tab_auto_unblocked_at', 'tab_balance', 'tab_block_auto', 'tab_blocked', 'tab_blocked_at'],
        old: {
          last_settled_at: null, tab_auto_unblocked_at: null, tab_balance: 6,
          tab_block_auto: true, tab_blocked: true, tab_blocked_at: '2026-12-10T06:10:00.000Z',
        },
        new: {
          last_settled_at: '2026-12-11T19:30:00.000Z', tab_auto_unblocked_at: '2026-12-11T19:30:00.000Z', tab_balance: 0,
          tab_block_auto: false, tab_blocked: false, tab_blocked_at: null,
        },
      })
      expect(title(entry)).toBe('Mo Member’s tab unblocked itself — paid in full')
    })

    it('describes Admin or Nikki lifting an automatic block early as an ordinary unblock', () => {
      const entry = row('members', 'update', {
        pk: MO, subject: 'Mo Member', via: 'POST /rpc/unblock_tab',
        changed: ['tab_block_auto', 'tab_blocked', 'tab_blocked_at'],
        old: { tab_block_auto: true, tab_blocked: true, tab_blocked_at: '2026-12-10T06:10:00.000Z' },
        new: { tab_block_auto: false, tab_blocked: false, tab_blocked_at: null },
      })
      expect(title(entry)).toBe('Unblocked Mo Member’s tab')
    })

    it('says why when undoing a payment puts an automatic block back', () => {
      const entry = row('members', 'update', {
        pk: MO, subject: 'Mo Member', via: 'POST /rpc/undo_tab_settlement',
        changed: ['tab_auto_unblocked_at', 'tab_block_auto', 'tab_blocked', 'tab_blocked_at'],
        old: { tab_auto_unblocked_at: '2026-12-11T19:30:00.000Z', tab_block_auto: false, tab_blocked: false, tab_blocked_at: null },
        new: { tab_auto_unblocked_at: null, tab_block_auto: true, tab_blocked: true, tab_blocked_at: '2026-12-11T19:40:00.000Z' },
      })
      const d = describeEntry(entry, { names })
      expect(d.title).toBe('Mo Member’s tab was blocked automatically')
      expect(d.lines[0]).toBe('Put back because the payment that had cleared it was undone')
    })

    it('still describes a block set by staff as before', () => {
      const entry = row('members', 'update', {
        pk: MO, subject: 'Mo Member', via: 'PATCH /members', changed: ['tab_blocked', 'tab_blocked_at', 'tab_blocked_by'],
        old: { tab_blocked: false, tab_blocked_at: null, tab_blocked_by: null },
        new: { tab_blocked: true, tab_blocked_at: '2026-12-01T20:02:00.000Z', tab_blocked_by: SAM },
      })
      expect(title(entry)).toBe('Blocked Mo Member’s tab')
    })

    it('has plain labels for the automatic-block columns', () => {
      expect(fieldLabel('tab_block_auto')).toBe('automatic tab block')
      expect(fieldLabel('tab_auto_unblocked_at')).toBe('time the tab unblocked itself')
    })
```

(`row`, `title`, `names`, `MO`, `SAM`, `describeEntry`, `describeWho` and `fieldLabel` are all already defined or imported at the top of that file.)

- [ ] **Step 2: Run them**

```bash
npm test -- --run src/lib/audit/describe.test.js
```

Expected: seven of the eight new tests fail (for example `expected 'Blocked Mo Member’s tab' to be 'Mo Member’s tab was blocked automatically'`, and `expected 'Tab block auto' to be 'automatic tab block'`); "still describes a block set by staff as before" passes.

- [ ] **Step 3: Labels**

In `src/lib/audit/describe.js`, replace lines 189-191:

```js
  tab_blocked: 'tab block',
  tab_blocked_at: 'time the tab was blocked',
  tab_blocked_by: 'who blocked the tab',
```

with:

```js
  tab_blocked: 'tab block',
  tab_blocked_at: 'time the tab was blocked',
  tab_blocked_by: 'who blocked the tab',
  tab_block_auto: 'automatic tab block',
  tab_auto_unblocked_at: 'time the tab unblocked itself',
```

- [ ] **Step 4: Titles**

In `memberRow`, replace lines 1012-1014:

```js
  const keys = changedKeys(entry)
  const quiet = ['last_settled_at', 'tab_blocked_at', 'tab_blocked_by']
  const main = keys.filter(k => !quiet.includes(k))
```

with:

```js
  const keys = changedKeys(entry)
  const quiet = ['last_settled_at', 'tab_blocked_at', 'tab_blocked_by', 'tab_block_auto', 'tab_auto_unblocked_at']
  const main = keys.filter(k => !quiet.includes(k))

  // An automatic block lifting itself. Whatever cleared the tab and the
  // unblock are one change to the row, made by the database trigger
  // members_tab_auto_unblock; tab_auto_unblocked_at is only ever stamped
  // by that trigger (a till cannot write it), which tells this apart from
  // Admin or Nikki pressing Unblock.
  if (keys.includes('tab_blocked') && after.tab_blocked === false && after.tab_auto_unblocked_at) {
    // Only settle_tab (the till) and record_tab_payment (the members' app)
    // take money. Anything else that reached zero was an adjustment or a
    // removed drink, which any member of staff can do: it must not read as
    // a payment.
    const via = String(entry.via ?? '')
    const paid = via.includes('settle_tab') || via.includes('record_tab_payment')
    return {
      title: paid
        ? `${possessive(safeName)} tab unblocked itself — paid in full`
        : `${possessive(safeName)} tab unblocked itself — brought to £0 without a payment`,
      lines: [
        ...(keys.includes('tab_balance') ? [`Tab from ${money(before.tab_balance)} to ${money(after.tab_balance)}`] : []),
        paid
          ? 'It had been blocked automatically; drinks can go on this tab again'
          : 'It had been blocked automatically. The balance was adjusted or a drink was removed, not paid; drinks can go on this tab again',
      ],
      category: 'tabs',
    }
  }
```

Then, a few lines below, replace the `tab_blocked` branch (lines 1033-1041 before this edit):

```js
    if (key === 'tab_blocked') {
      return {
        title: `${after.tab_blocked ? 'Blocked' : 'Unblocked'} ${possessive(safeName)} tab`,
        lines: [after.tab_blocked
          ? 'The till now refuses to put more drinks on this tab (cash or card only) until it is unblocked'
          : 'Drinks can go on this tab again'],
        category: 'tabs',
      }
    }
```

with:

```js
    if (key === 'tab_blocked') {
      // Blocked by the system (the one-off job of 10 December 2026), or put
      // back by undoing the payment that had lifted such a block.
      if (after.tab_blocked && after.tab_block_auto === true) {
        const undone = String(entry.via ?? '').includes('undo_tab_settlement')
        return {
          title: `${possessive(safeName)} tab was blocked automatically`,
          lines: [
            ...(undone ? ['Put back because the payment that had cleared it was undone'] : []),
            'The till refuses to put more drinks on this tab (cash or card only). The block lifts by itself when the tab is paid in full',
          ],
          category: 'tabs',
        }
      }
      return {
        title: `${after.tab_blocked ? 'Blocked' : 'Unblocked'} ${possessive(safeName)} tab`,
        lines: [after.tab_blocked
          ? 'The till now refuses to put more drinks on this tab (cash or card only) until it is unblocked'
          : 'Drinks can go on this tab again'],
        category: 'tabs',
      }
    }
```

- [ ] **Step 5: Run them**

```bash
npm test -- --run src/lib/audit/describe.test.js
```

Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add src/lib/audit/describe.js src/lib/audit/describe.test.js
git commit -m "$(cat <<'EOF'
feat: the Log describes automatic tab blocks and self-lifting in plain words

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 15: Member app — one line on My Tab when blocked

**Files:**
- Modify: `member-app/src/stores/authStore.js:40-47`
- Create: `member-app/src/stores/authStore.member.test.js`
- Modify: `member-app/src/pages/MyTabPage.jsx:43-47`
- Create: `member-app/src/pages/MyTabPage.blocked.test.jsx`

Verified: a member reads their own `members` row under the policy "Member read own row" (`20260319000000_member_auth.sql` line 29, `for select using (auth_user_id = auth.uid())`). It is row-level with no column grants, so the new columns are readable. The row is selected by an explicit column list in `fetchMember` with `.single()` and **no error handling**: naming a column the database does not have yet would return `data: null`, which the app treats as "not a member" and the whole app goes blank. So the read must fall back.

The member app has its own vitest (`cd member-app && npm test -- --run`); the root test run excludes it.

- [ ] **Step 1: Write the failing store test**

Create `member-app/src/stores/authStore.member.test.js`:

```js
import { describe, it, expect, vi, beforeEach } from 'vitest'

const { select, single } = vi.hoisted(() => ({ select: vi.fn(), single: vi.fn() }))

vi.mock('../lib/supabase', () => {
  const chain = { select, eq: () => chain, single }
  select.mockImplementation(() => chain)
  return {
    supabase: {
      auth: {
        getSession: vi.fn().mockResolvedValue({ data: { session: { user: { id: 'auth-1' } } } }),
        onAuthStateChange: vi.fn().mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } }),
      },
      from: vi.fn(() => chain),
    },
  }
})

import { useAuthStore } from './authStore'

const BASE = 'id, name, membership_number, membership_tier, tab_balance, email'

beforeEach(() => {
  select.mockClear()
  single.mockReset()
  useAuthStore.setState({ session: null, member: null, loading: true })
})

describe('authStore — loading the member row', () => {
  it('reads whether the tab is blocked, and whether that block is automatic', async () => {
    single.mockResolvedValue({
      data: { id: 'm1', name: 'Jane', tab_balance: 12.5, tab_blocked: true, tab_block_auto: true },
      error: null,
    })
    await useAuthStore.getState().init()
    expect(select).toHaveBeenCalledTimes(1)
    expect(select).toHaveBeenCalledWith(`${BASE}, tab_blocked, tab_block_auto`)
    expect(useAuthStore.getState().member).toMatchObject({ id: 'm1', tab_blocked: true, tab_block_auto: true })
  })

  it('still signs the member in on a database that does not have the new column yet', async () => {
    single
      .mockResolvedValueOnce({ data: null, error: { code: '42703', message: 'column members.tab_block_auto does not exist' } })
      .mockResolvedValueOnce({ data: { id: 'm1', name: 'Jane', tab_balance: 12.5 }, error: null })
    await useAuthStore.getState().init()
    expect(select).toHaveBeenCalledTimes(2)
    expect(select).toHaveBeenLastCalledWith(BASE)
    expect(useAuthStore.getState().member).toMatchObject({ id: 'm1', name: 'Jane' })
  })
})
```

- [ ] **Step 2: Run it**

```bash
cd member-app && npm test -- --run src/stores/authStore.member.test.js
```

Expected: both fail (first: `expected "spy" to be called with arguments: [ 'id, name, ..., tab_blocked, tab_block_auto' ]`; second: called 1 time, member is `null`).

- [ ] **Step 3: Read the block, with a fallback**

In `member-app/src/stores/authStore.js`, replace `fetchMember` (lines 40-47):

```js
async function fetchMember(authUserId) {
  const { data } = await supabase
    .from('members')
    .select('id, name, membership_number, membership_tier, tab_balance, email')
    .eq('auth_user_id', authUserId)
    .single()
  return data
}
```

with:

```js
const MEMBER_FIELDS = 'id, name, membership_number, membership_tier, tab_balance, email'

async function fetchMember(authUserId) {
  const read = columns => supabase
    .from('members')
    .select(columns)
    .eq('auth_user_id', authUserId)
    .single()

  // tab_blocked / tab_block_auto drive the one line on My Tab. This app can
  // be deployed before the database has tab_block_auto: any failure of the
  // fuller read is retried with the columns that have always been there,
  // so a member is never locked out of the app over a missing column.
  const full = await read(`${MEMBER_FIELDS}, tab_blocked, tab_block_auto`)
  if (!full.error) return full.data
  const { data } = await read(MEMBER_FIELDS)
  return data
}
```

- [ ] **Step 4: Run it**

```bash
cd member-app && npm test -- --run src/stores/authStore.member.test.js src/stores/authStore.test.js
```

Expected: all pass.

- [ ] **Step 5: Write the failing page test**

Create `member-app/src/pages/MyTabPage.blocked.test.jsx`:

```jsx
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import MyTabPage from './MyTabPage'

const state = vi.hoisted(() => ({ member: null }))

vi.mock('../stores/authStore', () => ({
  useAuthStore: () => ({ member: state.member }),
}))

vi.mock('../lib/supabase', () => ({
  supabase: { functions: { invoke: vi.fn() } },
}))

function renderPage(member) {
  state.member = member
  return render(<MemoryRouter><MyTabPage /></MemoryRouter>)
}

describe('MyTabPage — blocked tab', () => {
  it('tells a member whose tab was blocked automatically that paying lifts it', () => {
    renderPage({ id: 'm1', name: 'Jane', tab_balance: 12.5, tab_blocked: true, tab_block_auto: true })
    expect(screen.getByRole('status')).toHaveTextContent(
      'Your tab is blocked until it is paid in full. It unblocks by itself as soon as you pay.')
    expect(screen.getByRole('button', { name: /pay/i })).toBeInTheDocument()
  })

  it('sends a member whose tab staff blocked to the bar', () => {
    renderPage({ id: 'm1', name: 'Jane', tab_balance: 0, tab_blocked: true, tab_block_auto: false })
    expect(screen.getByRole('status')).toHaveTextContent(
      'Your tab is blocked. Please speak to a member of staff at the bar.')
  })

  it('says nothing about blocks when the tab is not blocked', () => {
    renderPage({ id: 'm1', name: 'Jane', tab_balance: 12.5 })
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })
})
```

- [ ] **Step 6: Run it**

```bash
cd member-app && npm test -- --run src/pages/MyTabPage.blocked.test.jsx
```

Expected: the first two fail (`Unable to find an accessible element with the role "status"`); the third passes.

- [ ] **Step 7: Add the line**

In `member-app/src/pages/MyTabPage.jsx`, replace lines 43-47:

```jsx
      <div className="bg-slate-800 rounded-3xl p-8 w-full max-w-sm text-center">
        <div className="text-slate-400 text-sm mb-2">Outstanding Tab</div>
        <div className={`text-5xl font-bold mb-8 ${hasBalance ? 'text-amber-400' : 'text-green-400'}`}>
          £{balance.toFixed(2)}
        </div>
```

with:

```jsx
      <div className="bg-slate-800 rounded-3xl p-8 w-full max-w-sm text-center">
        <div className="text-slate-400 text-sm mb-2">Outstanding Tab</div>
        <div className={`text-5xl font-bold ${member.tab_blocked ? 'mb-4' : 'mb-8'} ${hasBalance ? 'text-amber-400' : 'text-green-400'}`}>
          £{balance.toFixed(2)}
        </div>

        {member.tab_blocked && (
          <p role="status" className="text-red-300 text-sm font-semibold mb-6">
            {member.tab_block_auto
              ? 'Your tab is blocked until it is paid in full. It unblocks by itself as soon as you pay.'
              : 'Your tab is blocked. Please speak to a member of staff at the bar.'}
          </p>
        )}
```

- [ ] **Step 8: Run the member app's tests**

```bash
cd member-app && npm test -- --run
```

Expected: all pass, the existing `MyTabPage.test.jsx` included.

- [ ] **Step 9: Commit**

```bash
git add member-app/src/stores/authStore.js member-app/src/stores/authStore.member.test.js member-app/src/pages/MyTabPage.jsx member-app/src/pages/MyTabPage.blocked.test.jsx
git commit -m "$(cat <<'EOF'
feat: member app says when your tab is blocked and how it lifts

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 16: Staff guide

**Files:**
- Modify: `public/staff-guide.html` (the "Tabs nobody is paying" tip, line 362 in the worktree today, and one new line after it)

The owner's **main checkout** (`/Users/eoghainmclaughlin/Dionysus`) has an uncommitted rewrite of this same file, and the spec says it "must be reconciled first". You cannot see it and must not open or touch that checkout. If this task simply edited the old committed text, then after the merge the owner's checkout would hold local changes to a file master had just changed (their pull is refused until it is dealt with), and committing the rewrite over the top later would lose both new tips. So ask first.

- [ ] **Step 0: Ask the owner about their staff-guide rewrite (do not open the main checkout)**

Ask, and wait for the answer:

> Your main checkout has an uncommitted rewrite of `public/staff-guide.html`. Either commit and push it to master now and I will add the two new tips to your new text, or tell me to go ahead on the current text and you will re-apply the two tips yourself when you commit the rewrite.

- **They push it:** bring it into this branch, then do Steps 1-4 against the new text:

  ```bash
  git fetch origin && git rebase origin/master
  ```

  (Only the staff guide should differ; if the rebase stops on a conflict in any other file, stop and report it.) If the "Tabs nobody is paying" tip no longer exists in the rewrite, put both paragraphs from Steps 1 and 2 into whichever section now covers blocking a tab, as two `<div class="tip">` blocks in that section's style, and say where in the pull request body.
- **They say go ahead:** do Steps 1-4 on the text as it is, and keep the reviewer's note about the rewrite in the pull request body (Task 17 Step 6).

Steps 1-3 find their place by text, not by line number, so they work on either version.

- [ ] **Step 1: Correct the end of the existing tip**

Find the tip:

```bash
grep -n "Tabs nobody is paying" public/staff-guide.html
```

Expected: one line (362 if the owner's rewrite has not landed). It is one long `<div class="tip">` that begins `<strong>Tabs nobody is paying.</strong>`. Its last sentence is out of date (unblocking has been Admin and Nikki only since November). Replace this text at the end of that line:

```html
They can still pay their tab off as normal. Press <strong>Unblock tab</strong> in the same place when they're allowed to use it again.</div>
```

with:

```html
They can still pay their tab off as normal. A tab you block this way <strong>stays blocked even after it is paid off</strong>: the till says "Paid in full — tab is still blocked", and the Tabs page keeps it listed as <strong>Blocked — paid in full</strong> until it is unblocked. Only <strong>Admin or Nikki</strong> can press <strong>Unblock tab</strong>.</div>
```

- [ ] **Step 2: Add a tip for the December block**

On a new line directly after that tip, add:

```html
  <div class="tip"><strong>Tabs blocked on 10 December.</strong> On the morning of Thursday 10 December the till blocked every tab that still had money owing on it. On the Tabs page and the member's profile these read <strong>Blocked automatically on 10 Dec — lifts when the tab is paid</strong>. You don't need to do anything to lift one: as soon as the tab is <strong>paid in full</strong> (Settle, One more and settle, or by card in the members' app) it unblocks by itself and the till says "Tab paid — block lifted". A part payment does not lift it. Until then, take cash or card. If one needs lifting before it is paid, that is for Admin or Nikki, with Unblock tab as usual.</div>
```

- [ ] **Step 3: Check the page still reads correctly**

```bash
grep -n "Tabs blocked on 10 December\|Only <strong>Admin or Nikki</strong>" public/staff-guide.html
```

Expected: two matching lines, one directly after the other (the corrected tip, then the new one). Open `public/staff-guide.html` in a browser and read the two tips once.

- [ ] **Step 4: Commit**

```bash
git add public/staff-guide.html
git commit -m "$(cat <<'EOF'
docs: staff guide covers the 10 December block and who can unblock

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
```

---

### Task 17: Everything together, then the pull request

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
```

- [ ] **Step 2: The whole till suite, lint and build**

```bash
npm test -- --run && npm run lint && npm run build
```

Expected: every test file passes, no lint errors, the build completes.

- [ ] **Step 3: The member app suite and build**

```bash
cd member-app && npm test -- --run && npm run build
```

Expected: every test file passes, the build completes.

- [ ] **Step 4: Stop the local database**

```bash
supabase/tests/local-db.sh down
```

- [ ] **Step 5: Commit the design and this plan**

Both files are untracked in the worktree (`git status --short` shows them with `??`) and no earlier task adds them. The pull request body sends the reviewer to the go-live checklist in this plan, so it has to be in the pull request. The PR B plan (`docs/superpowers/plans/2026-12-07-tab-limits.md`) is left untracked on purpose: it goes in with PR B.

```bash
git add docs/superpowers/specs/2026-12-07-tab-december-block-and-limits-design.md docs/superpowers/plans/2026-12-07-tab-december-block.md
git commit -m "$(cat <<'EOF'
docs: design and plan for the 10 December tab block

Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
EOF
)"
git status --short
```

Expected from `git status --short`: only `?? docs/superpowers/plans/2026-12-07-tab-limits.md`.

- [ ] **Step 6: Push and open the pull request**

If the owner pushed their staff-guide rewrite (Task 16 Step 0), replace the `public/staff-guide.html` bullet under "Notes for review" with one line saying where the two tips went in the new text.

```bash
git push -u origin feat/tab-dec-block-and-limits
gh pr create --base master --title "feat: one-off tab block on 10 December; automatic blocks lift themselves" --body "$(cat <<'EOF'
## What

- At 06:10 UTC on Thursday 10 December 2026 a one-shot pg_cron job blocks every tab with money owing that staff have not already blocked, and then removes itself.
- A tab blocked that way unblocks itself the moment it is paid in full (till settle, part payment reaching zero, one more and settle, member-app card payment, adjustment to zero, last drink removed). Blocks set by staff are unchanged: Admin or Nikki lifts them.
- Undoing the payment that lifted an automatic block puts the block back.
- Till: automatic blocks read "Blocked automatically on 10 Dec — lifts when the tab is paid"; toasts "Tab paid — block lifted" / "Paid in full — tab is still blocked. Admin or Nikki can unblock it."; the Tabs page keeps blocked tabs that are paid in full, for Nikki.
- Till page: a blocked member on the sale is re-read once (when added, when a parked order comes back, when the page reopens), so a block that lifted on the Tabs page, in the members' app or on the other till stops greying out Tab. Putting an automatically blocked member on a sale says "blocked until it is paid in full — cash or card, or settle the tab".
- Log wording for the job and for a self-lift: "paid in full" for a payment, "brought to £0 without a payment" when an adjustment or a removed drink cleared it. Member app: one line on My Tab when blocked.

## Must be live, and every till reloaded, before 06:00 UTC on Thursday 10 December

See the go-live checklist in docs/superpowers/plans/2026-12-07-tab-december-block.md.

## Notes for review

- The self-lifting trigger is named `members_tab_auto_unblock` (not `members_auto_unblock` as in the design): Postgres fires BEFORE triggers in name order and it must fire after `members_guard_tab_unblock`. The migration and the SQL test explain and assert this.
- The unblock guard also refuses a till's direct write of `tab_auto_unblocked_at` (the design names only `tab_block_auto`): undo reads it to decide whether to put a block back, so a till that could blank it could settle, blank it and undo.
- The read after a payment (`tabBlockAfterPayment`) selects `tab_blocked, tab_balance` so the service worker can never answer it with what it cached for `isTabBlocked`, and gives up after 3 seconds so a dropped connection cannot hold up the receipt, the drawer or the round.
- The toast for an automatically blocked member put on a sale is new wording, not in the design's list.
- `supabase/tests/audit.test.sql` had a stale assertion (a till's plain UPDATE unblocking a tab) that stopped the file; fixed here.
- `public/staff-guide.html` changed at the "Tabs nobody is paying" tip (one sentence corrected, one tip added). The main checkout has an uncommitted rewrite of this file: carry these two paragraphs across when reconciling.
- No change to the audit layer's own code, so no `auditlog.accept_manifest()`.

## Test plan

- [x] `supabase/tests/local-db.sh up && supabase/tests/local-db.sh test` (3 files pass)
- [x] `npm test -- --run`, `npm run lint`, `npm run build`
- [x] `cd member-app && npm test -- --run && npm run build`
- [ ] Owner: production preview query (plan Task 6) shown to Nikki
- [ ] Owner: go-live checklist

🤖 Generated with [Claude Code](https://claude.com/claude-code)
EOF
)"
```

---

## Go-live checklist

Not code. For the owner, in this order. Times are UTC, which is UK time in December.

**Deadline: merged, deployed and on every till before 06:00 on Thursday 10 December 2026. The job fires at 06:10.**

### Before merging

1. Run the preview query from Task 6 through the read-only production wrapper and show Nikki the first list. Staff and house tabs that should not be blocked are cleared or adjusted by her before the 10th; there is no exemption in code.
2. Merge when the bar is shut or quiet. The migration takes a brief lock on `members` to add two columns and two triggers; it gives up after 10 seconds rather than hold up a sale (re-run the workflow if it does).

### Deploy order (verified in the repo)

3. Merging to `master` does two things by itself (`docs/till-device-setup.md` lines 29-35):
   - `.github/workflows/migrate.yml` runs `supabase db push --remote --yes` because the push touches `supabase/migrations/**`. Watch the Action go green.
   - Vercel builds and deploys the till bundle and the member app.
   Either may finish first; both orders are safe. Bundle first: `selectMembers` falls back to `*` when `tab_block_auto` does not exist yet, the Tabs page query only names columns production already has, the after-payment check reads only `tab_blocked` and `tab_balance`, and the member app retries without the new column. Migration first: an old bundle still refuses tab sales on these blocks (same `tab_blocked` flag) and simply words them as ordinary blocks.
4. Edge functions are not involved. Nothing to deploy by hand.

### After the Action is green (read-only checks)

5. The job exists:

```sql
begin read only;
select jobid, jobname, schedule, command, active
  from cron.job where jobname = 'tab-auto-block-dec-2026';
rollback;
```

   Expected: one row, schedule `10 6 10 12 *`, command `select run_tab_auto_block_dec_2026()`, active. **If there is no row the block will not happen**: stop and find out why before the 10th.

6. The triggers are in the right order:

```sql
begin read only;
select tgname from pg_trigger
 where tgrelid = 'public.members'::regclass and not tgisinternal
 order by tgname;
rollback;
```

   Expected to include, in this order: `aa_audit_guard_fields`, `members_guard_tab_unblock`, `members_tab_auto_unblock`, with nothing named later than `members_tab_auto_unblock` except `wallet_pass_on_email_add` and the `zz_audit_*` triggers (those are AFTER triggers and do not matter).

7. The audit layer is content: `select auditlog.coverage();` shows empty `missing`, `disabled` and `repointed`; `select * from auditlog.failures order by id desc limit 5;` shows nothing new.

### Tills

8. Reload **every** till onto the new bundle (reload the page on each). Confirm from the audit log's build stamp rather than by trust:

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

   Expected: for each till, the most recent row carries the build of the merge commit. A till still showing the old build has not been reloaded.
9. On one till, open Tabs: it loads, and any tab Nikki has blocked by hand that is already paid off now appears as "Blocked — paid in full".

### Staff

10. Send staff this WhatsApp message once every till is on the new version (step 8), and before Thursday:

```
*Tabs: change from Thursday 10 December*

1. On Thursday morning the till will automatically BLOCK every tab that still has money owing on it.

2. A blocked tab can't have drinks put on it. Take cash or card. When you add that member the till says their tab is "blocked until it is paid in full".

3. As soon as that tab is paid IN FULL (at the till, or by card in the members' app) it unblocks by itself. The till says "Tab paid — block lifted". A part payment does not unblock it.

4. If one of us blocked a tab by hand, nothing changes: it stays blocked even after it's paid, until Admin or Nikki unblocks it. The till says "Paid in full — tab is still blocked".

5. On the Tabs page the automatic ones read "Blocked automatically on 10 Dec — lifts when the tab is paid".

Any problems, ask Nikki.
```

   (The asterisks make the heading bold in WhatsApp. If Task 13 Step 5 was dropped, delete the last sentence of point 2, "When you add that member...".)

   Tell Nikki to expect, in the Log on the morning of the 10th, one alert per blocked member reading "X's tab was blocked automatically", by "Automatic job", tagged "Made outside the till". That is the list of who was blocked, not a problem.

### Thursday 10 December, after 06:10

11. Confirm it ran:

```sql
begin read only;
select name, membership_number, tab_balance, tab_blocked_at
  from members where tab_block_auto order by name;
select count(*) as job_still_scheduled from cron.job where jobname = 'tab-auto-block-dec-2026';
select status, return_message, start_time
  from cron.job_run_details
 where command like '%run_tab_auto_block_dec_2026%'
 order by start_time desc limit 3;
rollback;
```

   Expected: the first list matches the preview (less anyone who paid in the meantime), `job_still_scheduled` is 0, and the run shows `succeeded`.

12. **If it did not run** (no rows blocked, job still scheduled, or the migration landed after 06:10): in the Supabase SQL editor run `select auto_block_outstanding_tabs();`. It is the same block and safe to run more than once. It will be recorded as made by "Someone working directly in the database" rather than "Automatic job". Then remove the leftover job with `select cron.unschedule('tab-auto-block-dec-2026');` (if left, it removes itself harmlessly on 10 December 2027 without blocking anyone).

13. First payment of the day on a blocked tab: the till should say "Tab paid — block lifted", and the Log should show "X's tab unblocked itself — paid in full". If the Log instead shows "X's tab unblocked itself — brought to £0 without a payment", nobody paid: a member of staff adjusted that tab to £0 or removed its last drink, and the entry names them. That wording is the one for Nikki to look out for.

### Known and accepted

- Adjusting an automatically blocked tab down to £0, or removing its last drink, lifts the block. Any member of staff can do either; both are in the Log with who did it, worded "X's tab unblocked itself — brought to £0 without a payment" so they do not pass for a payment ("... — paid in full").
- If the connection drops in the three seconds after a payment, the till says nothing about the block (no "Tab paid — block lifted"). The block has still lifted in the database; the Tabs page and the member's next visit to the till show it.
- After undoing the payment that lifted a block, the tab reads "Blocked automatically on" the day of the undo, not 10 Dec (the original time was cleared when the block lifted).
- A till that is offline at 06:10 learns of the blocks when it next looks a member up online; a tab sale it rings offline in between is still accepted when it syncs (the block has always been enforced at the till, not in `create_order_with_items`).
- If the audit guards have been switched off by hand (`auditlog.settings.guards_enforced = false`), a till writing `tab_balance = 0` straight into a member's row is no longer put back, and would lift an automatic block. The nightly check already reports guards left off as serious.
