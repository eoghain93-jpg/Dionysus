# One-off tab block on 10 December, and per-member tab limits

> **Amended Friday 11 December 2026 (after the 10 December date was missed).** Where this document and the code disagree, the code and this note win.
>
> - The rule Nikki announced: every tab had to be settled by end of play on Thursday 10 December.
> - The block is no longer a 06:10 pg_cron job. It runs once, as migration `20261207120000_tab_auto_block.sql` is applied, and records itself in `tab_auto_block_runs` so it cannot run twice. It only acts between 11 and 31 December 2026.
> - Who is blocked: members not already blocked whose `tab_balance` is greater than everything put on the tab at or after `2026-12-11 06:00 UTC` (the end of the 10th's trading day). Payments count against the oldest debt first, whichever way they were made. Drinks count from when they were rung (`created_at`).
> - A staff Block pressed on an automatically blocked tab turns it into a hand block.
> - Everything else (self-lifting on full payment, hand blocks unchanged, undo re-blocks) is as written below.


Date: 2026-12-07. Base: `origin/master` at `ac9cce6`. Requested by Nikki (landlady).

## What was asked

1. Tabs still outstanding on the 10th get switched to blocked. Confirmed with the owner:
   - It covers drinks up to the end of trading on the 9th.
   - The block lands on the morning of the 10th.
   - It is a **one-off for 10 December 2026**, not a monthly rule (for now).
   - A tab blocked this way **unblocks itself** when the tab is cleared.
   - A block set by staff by hand is unchanged: it stays until Admin or Nikki lifts it, even after payment.
2. Nikki can set a custom limit on an individual member's tab.

## What already exists (do not rebuild)

- `members.tab_blocked`, `tab_blocked_at`, `tab_blocked_by`. Any till blocks with a plain UPDATE (`src/lib/tabs.js`).
- Unblock is Admin/Nikki only: `unblock_tab` RPC checks the signed-in staff member (`auditlog.ctx()`) has `members.can_unblock_tabs`; the `members_guard_tab_unblock` trigger (`before update of tab_blocked`) refuses any other blocked-to-unblocked change from till, member or anon callers (`20261124120000_tab_unblock_admin_only.sql`).
- A blocked tab is refused **at the till only**: `OrderPanel.jsx` disables Tab; `TillPage.handleCheckout` re-reads `tab_blocked` when online and refuses with a toast and a `tab.sale_refused_blocked` event. `create_order_with_items` deliberately has no check, because it also replays queued sales and `saveOrder` treats any RPC error as a network failure (prints, clears the cart, retries forever).
- Paying never unblocks. No tab limit exists. "Overdue" is display-only (14+ days since last payment).

## Design

Two pull requests, built back to back and both wanted live straight away (owner, 7 December). PR A has a hard date (live and on every till before 06:00 UTC on Thursday 10 December) and merges first; PR B follows immediately and must not hold PR A up.

### PR A: one-off block and self-lifting automatic blocks

**Schema** (one migration, additive)

- `members.tab_block_auto boolean not null default false`: true while the current block was made by the system.
- `members.tab_auto_unblocked_at timestamptz`: when an automatic block last lifted itself.

**The block**

- `auto_block_outstanding_tabs() returns integer`: security definer, `set search_path = public`, execute revoked from public, anon and authenticated.
- One statement: `update members set tab_blocked = true, tab_blocked_at = now(), tab_blocked_by = null, tab_block_auto = true where coalesce(tab_balance, 0) > 0 and not tab_blocked`. A single UPDATE re-checks the balance under the row lock, so a payment landing at that moment is not blocked.
- Members already blocked by staff are left exactly as they are (manual, Nikki lifts).
- At 06:10 UTC on the 10th every balance is for drinks up to the 9th's trading day, so "balance above zero" is the whole rule. No date arithmetic.
- Scheduled once: a `pg_cron` job `tab-auto-block-dec-2026` at `10 6 10 12 *` that calls the function and then unschedules itself. Running the function again by hand later is safe.

**Self-lifting**

- New trigger `members_auto_unblock` (`before update on members`): when `old.tab_blocked and old.tab_block_auto` and the new `tab_balance` is zero or less, set `tab_blocked = false`, `tab_blocked_at = null`, `tab_blocked_by = null`, `tab_block_auto = false`, `tab_auto_unblocked_at = now()`.
- One place covers every way a tab clears: till settle, part payment reaching zero, one more and settle, card payment from the member app (`record_tab_payment`), adjustment, removed order. No money function is restated for this.
- The existing unblock guard is column-specific, so it does not fire for a change made by another BEFORE trigger. A SQL test asserts this explicitly so a future change to the guard cannot silently break it.
- Known consequence: any staff member who adjusts an automatically blocked tab down to £0, or removes its last drink, lifts the block. Both are already audited with who did it.
- The same trigger clears `tab_block_auto` whenever `tab_blocked` goes false by any route (Nikki lifting an automatic block early).
- The guard trigger gains one rule: a till, member or anon caller cannot change `tab_block_auto` directly.

**Undo**

- `undo_tab_settlement` is restated from its latest body (with its hardening): if the settlement being undone is the one that lifted an automatic block (`tab_auto_unblocked_at >= ` the settlement's `created_at`), the automatic block is put back. Otherwise settle-then-undo would be a way round the block.

**Till**

- `MEMBER_COLUMNS` gains `tab_block_auto`.
- Tabs page and member profile: an automatic block reads "Blocked automatically on 10 Dec — lifts when the tab is paid". Manual blocks read as today.
- When a payment lifts an automatic block: toast "Tab paid — block lifted".
- When a payment clears a **manually** blocked tab: toast "Paid in full — tab is still blocked. Admin or Nikki can unblock it."
- `fetchOpenTabs` also returns blocked members with a zero balance, tagged "Blocked — paid in full", so Nikki has a list of manual blocks waiting on her.
- `src/lib/audit/describe.js`: labels for the new columns; "X's tab was blocked automatically" for the job; "X's tab unblocked itself — paid in full".
- Member app My Tab: one line when blocked.

**Before the 10th**

- Read-only production query listing who would be blocked (balance above zero, not already blocked), shown to Nikki. This is also where staff or house tabs that should be exempt get spotted; exemptions are handled by her clearing or adjusting them, not by code.
- Every till reloaded onto the new bundle, confirmed from the audit log's build stamp. An old bundle still refuses sales on these blocks (same flag) but shows them as ordinary blocks.

### PR B: per-member tab limits

**Schema and permission**

- `members.tab_limit numeric(10,2)`, null meaning no limit, check `>= 0`.
- `set_tab_limit(p_member_id uuid, p_limit numeric)`: modelled on `unblock_tab`. Refuses member and anon; for a till, requires the signed-in staff member to have `can_unblock_tabs` (Admin and Nikki), a PIN-verified session (`staff_trust = 'pin'`) and a PIN set. Raises `insufficient_privilege` with "Only Admin or Nikki can set a tab limit".
- Guard trigger: a till, member or anon caller cannot change `tab_limit` except through that RPC, and cannot change `can_unblock_tabs` at all (today a till session can grant itself that flag). `is distinct from` comparisons, so a member form re-sending unchanged values is not refused.
- `unblock_tab` is restated with the same PIN-verified-session requirement.

**Enforcement: at the till, the same place as blocks**

- Before a tab sale, one fresh read of `tab_blocked`, `tab_balance`, `tab_limit` (`fetchTabStanding`, replacing `isTabBlocked`). If the read fails, fall back to the cached member row rather than skipping the check. If the column is missing (bundle ahead of migration), fall back to the blocked check alone.
- The balance used for the check adds this till's queued tab sales for that member (`db.pendingOrders`), and the cached balance is bumped after any tab sale, so consecutive rounds add up offline.
- Over the limit: nothing is written; toast "This would take {name}'s tab to £X — over their £Y limit. Take cash or card"; audit event `tab.sale_refused_over_limit`. Landing exactly on the limit is allowed. A limit below the current balance is allowed and stops further tab sales.
- `OrderPanel.jsx`: Tab disabled with "Over tab limit — take cash or card"; shows "Tab £B of £L limit".
- Not limited: settling, part payments, one more and settle, undo.
- Adjust Tab > add on a blocked tab or past the limit: allowed (corrections must stay possible), with a warning and a severity-2 audit event so it reaches Nikki's alerts.

**UI**

- Member profile: "Tab limit" with Set and Remove, shown only to staff who can unblock.
- Tabs page: "Limit £X" and an "Over limit" tag wherever balance exceeds limit.

**What is given up, knowingly**

- The limit, like the block today, is firm on an online till and best-effort on an offline one or between two tills in the same second. Anything that slips through shows as "Over limit". A database-enforced version (live sales send a flag, replays never refused) is possible later; it means restating `create_order_with_items` and changing `saveOrder`.

## Tests (written first)

- `supabase/tests/tab_auto_block.test.sql`: blocks a positive balance; leaves zero balances and manual blocks alone; second run changes nothing; execute denied to authenticated; full settle lifts an automatic block and not a manual one; part payment does not lift; `record_tab_payment` to zero lifts; a till's direct UPDATE of `tab_blocked = false` is still refused; a till cannot write `tab_block_auto`; Nikki's `unblock_tab` clears the auto flag; undo of the lifting settlement re-blocks.
- `supabase/tests/audit.test.sql`: `set_tab_limit` allowed and refused cases (unflagged staff, claimed session, no PIN, member, anon); direct write of `tab_limit` or `can_unblock_tabs` refused; unchanged re-send accepted; `create_order_with_items` over the limit still succeeds; fix the stale assertion at lines 1249-1256 that expects a till's plain UPDATE to unblock.
- Vitest: `tabs.test.js` helpers (pence comparison, at-limit, queued sales counted); TillPage and OrderPanel refusal, fallback-to-cache and missing-column cases; two consecutive offline rounds; MemberProfile gating; `describe.test.js`.
- SQL tests and `npm test` are run by hand; CI runs neither.

## Docs

- `public/staff-guide.html`: the December block, self-lifting versus manual blocks, limits, and that only Admin or Nikki can unblock or set limits. The local checkout has an uncommitted rewrite of this file that must be reconciled first.

## Out of scope

- A recurring monthly block. The function is reusable; making it monthly later needs a rule for which drinks count (payments against oldest drinks first) and a decision on timing.
- Moving "remove drink from tab" into one transaction (a half-failed removal can leave a phantom balance; the preview list will show any before the 10th).
