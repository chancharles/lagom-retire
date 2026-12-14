---
name: verify-and-release
description: >-
  Use before finishing any code change in lagom-retire to run typechecking,
  unit and golden-master tests, snapshot updates, and the GitHub Pages build.
---

# Verify & Release (`lagom-retire`)

Always run full verification from the repository root before completing a task.

## Steps

1. **Update golden snapshots (only when ledger outputs changed intentionally)**
   ```sh
   npx vitest run -u app/src/engine/ledgerGolden.test.ts
   ```
   Confirm `app/src/engine/__snapshots__/` contains only `ledgerGolden.test.ts.snap` and no orphaned `.snap` files.

2. **Run full typecheck, test suite, and production build**
   ```sh
   npm run typecheck && npm test && npm run build
   ```
   (In `mise`-managed environments, `mise run check` runs the same sequence.)

3. **Verify build artifacts**
   - Confirm exit code `0` for `tsc --noEmit`, `vitest run`, and `vite build`.
   - Confirm `docs/index.html`, `docs/data/sp500.json`, `docs/data/nasdaq.json`, and worker bundles in `docs/assets/` (`gauntlet.worker-*.js`, `optimizer.worker-*.js`) built cleanly.
