---
name: extend-worker-pools
description: >-
  Use when modifying, extending, or debugging the Historical Gauntlet or
  Strategy Optimizer Web Worker pools, streaming progress, or cancellation in
  lagom-retire.
---

# Extend & Debug Web Worker Pools

Both Historical Gauntlet (`app/src/utils/gauntletWorkerPool.ts` + `app/src/workers/gauntlet.worker.ts`) and Strategy Optimizer (`app/src/utils/optimizerWorkerPool.ts` + `app/src/workers/optimizer.worker.ts`) offload cohort simulations across up to `min(4, navigator.hardwareConcurrency)` module workers.

## Rules & Patterns

1. **Plain structured-cloneable payloads**
   - Never pass class instances, functions, or `Map`/`Set` across `postMessage` unless explicitly reconstructed inside the worker.
   - Send `series`, `dailySeries`, `nasdaqSeries`, and `nasdaqDailySeries` once via `initDatasets()`; each worker builds its own `nasdaqLookup` in memory.

2. **Monotonic `activeRunId` race-condition guard**
   - Increment `activeRunId` on every `run()` and `cancel()`.
   - In `onmessage`, drop any response where `msg.runId !== this.activeRunId` before invoking UI callbacks, **but still mark the worker idle and dispatch the next pending batch** for the current active run.

3. **Lifecycle & SSR/Test fallback**
   - Always call `pool.dispose()` on component unmount (handles React StrictMode double-mount cleanly without leaking workers).
   - Keep the `typeof Worker === 'undefined'` `window.setTimeout(..., 0)` fallback in `useIncrementalGauntlet.ts` and `StrategyOptimizerModal.tsx` for Node/Vitest environments.

4. **Optimizer memory & UI invariants**
   - Keep at most Top 10 surviving results per combination (`TOP_PER_COMBINATION_LIMIT = 10`) in `survivingByCombo` + `survivedCountByCombo`, and persist checkpoints in `localStorage` via `saveGridSearch`.
   - When `gridState.status === 'running'`, keep all modal controls disabled except **Stop & Keep Best**.

5. **Verification**
   - Add mock-worker concurrency tests (stale `runId`, `cancel()`, out-of-order batch completion, `dispose()`) in `app/src/utils/gauntletWorkerPool.test.ts` and `app/src/utils/optimizerWorkerPool.test.ts`.
   - Run `npm run typecheck && npm test && npm run build` and verify worker bundles emit in `docs/assets/`.
