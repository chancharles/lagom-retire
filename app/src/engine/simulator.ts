export {
  buildGauntletSummary,
  DEFAULT_PARAMS,
  getGauntletCohortSlots,
  runHistoricalGauntlet,
  simulateCohort,
  sliceCohortToYears,
  sliceGauntletSummaryToYears,
} from './cohortSimulator';
export type {
  GauntletCohortSlot,
  SimulateCohortOptions,
} from './cohortSimulator';

export {
  getDrawdownExitTotalTranches,
  getStartingInvestableCad,
  isCashStartStrategy,
} from './strategyCommands';

export {
  buildDeploymentCombinationConfigs,
  buildDeploymentGridEntries,
  compareStrategies,
  DEFAULT_OPTIMIZER_PRIORITY,
  evaluateGridEntry,
  evaluateGridEntryAllYears,
  evaluateStrategiesAcrossAllYears,
  evaluateStrategiesForYear,
  getAllStartIndices,
  getAvailableStartYears,
  getCompleteStartIndices,
  sortDepletedResults,
  sortSurvivingResults,
  STRATEGY_PRESETS,
} from './strategyOptimizer';
export type {
  GridSearchEntry,
  StrategyPresetDefinition,
} from './strategyOptimizer';
