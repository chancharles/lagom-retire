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
  getSortedCombinationFilterOptions,
  getStrategyCombinationKey,
  rankFilteredSurvivingResults,
  sortDepletedResults,
  sortSurvivingResults,
  STRATEGY_COMBINATION_OPTIONS,
  STRATEGY_PRESETS,
  TOP_PER_COMBINATION_LIMIT,
} from './strategyOptimizer';
export type {
  GridSearchEntry,
  RankedSurvivingResult,
  SortedCombinationFilterOption,
  StrategyCombinationKey,
  StrategyPresetDefinition,
} from './strategyOptimizer';
