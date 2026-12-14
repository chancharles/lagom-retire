---
name: double-entry-ledger-command
description: >-
  Use when adding or modifying any financial command, transaction type, tax
  rule, or balance mutation in the lagom-retire simulation engine.
---

# Double-Entry Ledger Command Workflow

In `lagom-retire`, `DoubleEntryLedger` (`app/src/engine/doubleEntryLedger.ts`) is the single source of truth for all account balances and the Era Replay transactions table. Direct mutation or side-channel modification of account balances outside a posted ledger transaction is strictly forbidden.

## Steps

1. **Extend types (if adding a new transaction or account type)**
   - Add any new `AssetAccount`, `WrapperAccount`, or `JournalEntryKind` in `app/src/engine/doubleEntryLedger.ts` (including zero-balance initializers).
   - Add any new `TradeTransaction['type']` in `app/src/engine/types.ts`.

2. **Write a balanced command executor in `app/src/engine/accountLedger.ts`**
   - Modify balances **only** via `ledger.postEntry(...)`.
   - Ensure both `assetPostings` (asset/income/expense/equity accounts) and `wrapperPostings` (wrapper/income/expense/equity accounts) sum to `0` (`assertBalancedPostings` enforces this at runtime).
   - Keep Non-Reg Adjusted Cost Base (`nonRegAcb`) updates consistent with buys, sells, dividends, and scheduled income.

3. **Invoke from `app/src/engine/cohortSimulator.ts` and project rows**
   - Call the executor at the right step in both the monthly and daily simulation loops.
   - Update `projectTransactions` in `app/src/engine/doubleEntryLedger.ts` if the new `JournalEntryKind` needs custom `TradeTransaction` formatting.
   - If the new transaction type appears in Era Replay, add filter chips, icons, and row rendering in `app/src/components/ReplayView.tsx` (exclude non-expense entries from `scheduledExpensesByYear`).

4. **Test and update the golden snapshot**
   - Add unit tests in `app/src/engine/doubleEntryLedger.test.ts` and `app/src/engine/accountLedger.test.ts` verifying zero-sum postings and replay from zero.
   - If intentional ledger behavior changed, update `app/src/engine/__snapshots__/ledgerGolden.test.ts.snap` with `npx vitest run -u app/src/engine/ledgerGolden.test.ts` and verify no orphaned `.snap` files remain.
   - Run `npm run typecheck && npm test && npm run build`.
