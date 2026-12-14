---
name: add-simulation-param-or-strategy
description: >-
  Use when adding, modifying, or removing a SimulationParams field, deployment
  strategy, market-timing rule, or withdrawal strategy in lagom-retire.
---

# Add or Modify a Simulation Parameter or Strategy

Changes to `SimulationParams` or strategy enums touch config validation, persistence, optimizer grid search, UI controls, documentation copy, and tests.

## Checklist

1. **Core types & config**
   - Update `SimulationParams` (and enum unions) in `app/src/engine/types.ts`.
   - Add/update defaults in `simulation.config.json` and validation in `app/src/engine/config.ts` (`parseSimulationParams`).
   - Check `scenarios/*.json` so scenario fixtures stay valid against `parseSimulationParams`.

2. **Persistence & JSON import/export**
   - Update `app/src/utils/storage.ts`: handle legacy `localStorage` values gracefully (e.g., migrate removed enum values to `defaults` instead of throwing, and invalidate incompatible grid-search checkpoints).
   - Verify `app/src/engine/modelJson.ts` (`serializeModelJson` / `parseModelJson`) handles the field cleanly.

3. **Engine & Optimizer**
   - Update command generation in `app/src/engine/strategyCommands.ts` (and `cohortSimulator.ts` if needed).
   - Update `app/src/engine/strategyOptimizer.ts`:
     - Update `STRATEGY_PRESETS`, `STRATEGY_COMBINATION_OPTIONS`, `getStrategyCombinationKey`, and `buildDeploymentCombinationConfigs`.
     - Update `buildDeploymentGridEntries` (Phase 1 baseline + grid loops) and its canonical deduplication key so irrelevant sliders don't create duplicate grid entries.
   - Re-export any new public symbols in `app/src/engine/simulator.ts`.

4. **UI & Documentation Copy**
   - Update `app/src/components/Sidebar.tsx` under the matching collapsible section (`Deployment Strategy`, `Market Timing & Exit Strategy`, `Drawdown Strategy`, etc.). Use `SliderField` with its `tooltip` prop (`Info` + `role="tooltip"`) when parameters need inline explanation.
   - Update `app/src/engine/strategyDocs.ts` and `app/src/components/StrategyGuideModal.tsx` so user-facing copy matches the exact code behavior.
   - Update `README.md` if strategies or sections changed.

5. **Tests & Verification**
   - Update `app/src/engine/config.test.ts` and `app/src/engine/simulator.test.ts` (including combination counts and grid entry assertions).
   - Run `npm run typecheck && npm test && npm run build`.
