import { percentile, runHistoricalGauntlet, simulateCohort } from './cohortSimulator';
import { describeHistoricalEra } from './sp500';
import { getDrawdownExitTotalTranches } from './strategyCommands';
import type {
  AthTriggerIndex,
  CohortResult,
  DailyPoint,
  DeploymentCombinationConfig,
  DeploymentStrategy,
  DrawdownReference,
  GridIndexScope,
  MarketTimingStrategy,
  MonthlyPoint,
  NasdaqLookup,
  OptimizerPriorityMetric,
  RebalanceMode,
  SimulationParams,
  StrategyComparisonRow,
  YearStrategyResult,
  YearStrategySummary,
} from './types';

export interface StrategyPresetDefinition {
  id: string;
  label: string;
  description: string;
  patch: Partial<SimulationParams>;
}

export const STRATEGY_PRESETS: StrategyPresetDefinition[] = [
  {
    id: 'lump_fixed',
    label: 'Lump Sum + Fixed',
    description: '100% immediate deployment; fixed inflation-adjusted spending; cash reserve as last-resort backstop.',
    patch: {
      deploymentStrategy: 'lump_sum',
      withdrawalStrategy: 'fixed',
      cashReserveMode: 'dynamic_bucket',
      marketTimingStrategy: 'buy_and_hold',
    },
  },
  {
    id: 'dca_fixed',
    label: '24-Mo DCA + Fixed',
    description: 'Equity sleeve deployed over 24 months; fixed inflation-adjusted spending.',
    patch: {
      deploymentStrategy: 'dca',
      dcaMonths: 24,
      withdrawalStrategy: 'fixed',
      cashReserveMode: 'dynamic_bucket',
      marketTimingStrategy: 'buy_and_hold',
    },
  },
  {
    id: 'spend_first',
    label: 'Spend 5-Yr Cash First',
    description: 'Lump Sum investable pool compounds untouched in Years 1–5 while spending down the cash reserve.',
    patch: {
      deploymentStrategy: 'lump_sum',
      withdrawalStrategy: 'fixed',
      cashReserveMode: 'spend_first',
      marketTimingStrategy: 'buy_and_hold',
    },
  },
  {
    id: 'cash_bucket_shield',
    label: '5-Yr Volatility Bucket',
    description: 'Lump Sum + draw from cash reserve when S&P 500 is down ≥10% from peak; refill on recovery.',
    patch: {
      deploymentStrategy: 'lump_sum',
      withdrawalStrategy: 'cash_bucket',
      cashReserveMode: 'dynamic_bucket',
      marketTimingStrategy: 'buy_and_hold',
    },
  },
  {
    id: 'drawdown_exit',
    label: 'Sell -10% ATH → Timed Re-Entry',
    description: 'Sell all equities on a configurable ATH/Peak drop; sit in cash and buy back after N months.',
    patch: {
      deploymentStrategy: 'lump_sum',
      withdrawalStrategy: 'fixed',
      cashReserveMode: 'dynamic_bucket',
      marketTimingStrategy: 'drawdown_exit',
    },
  },
  {
    id: 'dip_buy_ath_sell',
    label: 'Dip Buy (-15/-30/-40) → ATH Sell (+15/+30/+40)',
    description: 'Sit in cash; buy 20%/40%/40% at -15%/-30%/-40% from ATH; sell 20%/30%/all at +15%/+30%/+40% above prior ATH.',
    patch: {
      deploymentStrategy: 'lump_sum',
      withdrawalStrategy: 'fixed',
      cashReserveMode: 'dynamic_bucket',
      marketTimingStrategy: 'dip_buy_ath_sell',
    },
  },
];

export function compareStrategies(
  series: MonthlyPoint[],
  baseParams: SimulationParams,
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
): StrategyComparisonRow[] {
  return STRATEGY_PRESETS.map((preset) => {
    const gauntlet = runHistoricalGauntlet(
      series,
      {
        ...baseParams,
        ...preset.patch,
      },
      dailySeries,
      nasdaqLookup,
    );
    const drawdowns = gauntlet.completeCohorts
      .map((c) => c.maxRealPortfolioDrawdown)
      .sort((a, b) => a - b);

    const dropPctLabel = Math.round(baseParams.drawdownExitDropPct * 100);
    const spreadStepPart =
      baseParams.drawdownExitSpreadStepMonths > 1
        ? `@${baseParams.drawdownExitSpreadStepMonths}m`
        : '';
    const spreadSuffix =
      getDrawdownExitTotalTranches(baseParams) > 1
        ? ` (${baseParams.drawdownExitSpreadMonths}m${spreadStepPart} spread)`
        : '';
    const label =
      preset.id === 'drawdown_exit'
        ? `Sell -${dropPctLabel}% ATH → ${baseParams.drawdownExitReentryMonths}-Mo Re-Entry${spreadSuffix}`
        : preset.label;

    return {
      id: preset.id,
      label,
      description: preset.description,
      survivalRate: gauntlet.survivalRate,
      survivalCount: gauntlet.survivalCount,
      totalCompleteCount: gauntlet.totalCompleteCount,
      medianEndingReal: gauntlet.medianEndingReal,
      p10EndingReal: gauntlet.p10EndingReal,
      worstEndingReal: gauntlet.worstEndingReal,
      worstDepletionYear: gauntlet.worstDepletionYear,
      medianMaxDrawdown: percentile(drawdowns, 0.5),
    };
  });
}

function formatDeploymentLabel(
  deploymentStrategy: DeploymentStrategy,
  baseParams: SimulationParams,
): string {
  const waitSuffix =
    deploymentStrategy !== 'all_cash' && baseParams.initialWaitMonths > 0
      ? `, wait ${baseParams.initialWaitMonths}m`
      : '';
  switch (deploymentStrategy) {
    case 'lump_sum':
      return `Lump Sum to Target${waitSuffix}`;
    case 'all_cash':
      return 'Hold Current Allocation';
    case 'dca':
      return `DCA to Target (${baseParams.dcaMonths}m${baseParams.dcaStepMonths > 1 ? `/${baseParams.dcaStepMonths}m` : ''}${waitSuffix})`;
    case 'drawdown_tranches':
      return `DCA + Dip Accel (${Math.round(baseParams.day1EquityPct * 100)}% Day 1, ${baseParams.dcaMonths}m${baseParams.dcaStepMonths > 1 ? `/${baseParams.dcaStepMonths}m` : ''}${waitSuffix})`;
  }
}

function formatMarketTimingLabel(
  marketTimingStrategy: MarketTimingStrategy,
  baseParams: SimulationParams,
): string {
  switch (marketTimingStrategy) {
    case 'buy_and_hold':
      return 'Buy & Hold';
    case 'drawdown_exit': {
      const dropPctLabel = Math.round(baseParams.drawdownExitDropPct * 100);
      const spreadStepPart =
        baseParams.drawdownExitSpreadStepMonths > 1
          ? `@${baseParams.drawdownExitSpreadStepMonths}m`
          : '';
      const spreadPart =
        getDrawdownExitTotalTranches(baseParams) > 1
          ? `/${baseParams.drawdownExitSpreadMonths}m${spreadStepPart} spread`
          : '';
      return `Sell -${dropPctLabel}% ATH (${baseParams.drawdownExitReentryMonths}m${spreadPart})`;
    }
    case 'dip_buy_ath_sell':
      return 'Dip Buy (-15/-30/-40%) → ATH Sell (+15/+30/+40%)';
  }
}

export function buildDeploymentCombinationConfigs(
  baseParams: SimulationParams,
): DeploymentCombinationConfig[] {
  const deployments: DeploymentStrategy[] = [
    'lump_sum',
    'all_cash',
    'dca',
    'drawdown_tranches',
  ];
  const timings: MarketTimingStrategy[] = ['buy_and_hold', 'drawdown_exit'];

  const configs: DeploymentCombinationConfig[] = [];
  for (const marketTimingStrategy of timings) {
    for (const deploymentStrategy of deployments) {
      configs.push({
        id: `${deploymentStrategy}__${marketTimingStrategy}`,
        label: `${formatDeploymentLabel(deploymentStrategy, baseParams)} + ${formatMarketTimingLabel(marketTimingStrategy, baseParams)}`,
        deploymentStrategy,
        marketTimingStrategy,
        params: {
          ...baseParams,
          deploymentStrategy,
          marketTimingStrategy,
        },
      });
    }
  }

  configs.push({
    id: 'dip_buy_ath_sell',
    label: formatMarketTimingLabel('dip_buy_ath_sell', baseParams),
    deploymentStrategy: 'lump_sum',
    marketTimingStrategy: 'dip_buy_ath_sell',
    params: {
      ...baseParams,
      deploymentStrategy: 'lump_sum',
      marketTimingStrategy: 'dip_buy_ath_sell',
    },
  });

  return configs;
}

export function getAvailableStartYears(series: MonthlyPoint[]): number[] {
  const years: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < series.length - 12; i += 1) {
    const pt = series[i];
    if (pt.year < 1928) continue;
    if (seen.has(pt.year)) continue;
    seen.add(pt.year);
    years.push(pt.year);
  }
  return years;
}

function findStartIndexForYear(series: MonthlyPoint[], year: number): number {
  const exact = series.findIndex((p) => p.year === year);
  if (exact >= 0) return exact;
  const after = series.findIndex((p) => p.year >= year);
  return after >= 0 ? after : 0;
}

export const DEFAULT_OPTIMIZER_PRIORITY: OptimizerPriorityMetric[] = [
  'wealth',
  'min_tight_years',
];

export function getAllStartIndices(
  series: MonthlyPoint[],
  minYear = 1928,
): number[] {
  const indices: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < series.length - 12; i += 1) {
    const pt = series[i];
    if (pt.year < minYear) continue;
    if (seen.has(pt.year)) continue;
    seen.add(pt.year);
    indices.push(i);
  }
  return indices;
}

export function getCompleteStartIndices(
  series: MonthlyPoint[],
  horizonYears: number,
  minYear = 1928,
): number[] {
  const targetMonths = Math.max(12, Math.round(horizonYears * 12));
  const indices: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < series.length - 12; i += 1) {
    const pt = series[i];
    if (pt.year < minYear) continue;
    if (seen.has(pt.year)) continue;
    seen.add(pt.year);
    if (series.length - 1 - i >= targetMonths) {
      indices.push(i);
    }
  }
  return indices;
}

export function getStartIndicesForYears(
  series: MonthlyPoint[],
  years: readonly number[],
): number[] {
  const sortedYears = Array.from(
    new Set(years.filter((y) => Number.isInteger(y))),
  ).sort((a, b) => a - b);
  const indices: number[] = [];
  for (const yr of sortedYears) {
    const idx = series.findIndex((p) => p.year === yr);
    if (idx >= 0 && idx < series.length - 12) {
      indices.push(idx);
    }
  }
  return indices;
}

export function formatSelectedYearsLabel(
  years: readonly number[],
  includePartialHorizon: boolean,
  isAllAvailable = false,
): string {
  if (years.length === 0) return 'No years selected';
  if (years.length === 1) return `${years[0]}`;
  const isContiguous = years.every(
    (y, idx) => idx === 0 || y === years[idx - 1] + 1,
  );
  const partialTag = includePartialHorizon ? ', incl. partial' : '';
  if (isContiguous) {
    const rangeStr = `${years[0]}–${years[years.length - 1]}`;
    return isAllAvailable
      ? `All Years (${rangeStr}, ${years.length} cohorts${partialTag})`
      : `${rangeStr} (${years.length} cohorts${partialTag})`;
  }
  if (years.length <= 5) {
    return `${years.length} Selected Years (${years.join(', ')})`;
  }
  return `${years.length} Selected Years (${years.slice(0, 4).join(', ')} … ${years[years.length - 1]})`;
}

function aggregateAllYearsCohorts(
  meta: {
    id: string;
    label: string;
    deploymentStrategy: DeploymentStrategy;
    marketTimingStrategy: MarketTimingStrategy;
  },
  cohorts: CohortResult[],
  paramsPatch?: Partial<SimulationParams>,
): YearStrategyResult {
  const cohortCount = cohorts.length;
  const survivalCount = cohorts.filter((c) => c.survived).length;
  const survived = cohortCount > 0 && survivalCount === cohortCount;
  const survivalRate = cohortCount > 0 ? survivalCount / cohortCount : 0;

  let sumEndingReal = 0;
  let sumEndingNominal = 0;
  let sumEndingAfterTaxReal = 0;
  let sumEndingAfterTaxNominal = 0;
  let sumEstateTaxReal = 0;
  let sumEstateTaxNominal = 0;
  let sum5YrReal = 0;
  let count5YrReal = 0;
  let sum5YrNominal = 0;
  let count5YrNominal = 0;
  let sum10YrReal = 0;
  let count10YrReal = 0;
  let sum10YrNominal = 0;
  let count10YrNominal = 0;
  let sumMinReal = 0;
  let sumTightMonths = 0;
  let sumMaxDd = 0;
  let sumUnderwater = 0;
  let minDepletionYear: number | null = null;

  for (const c of cohorts) {
    sumEndingReal += c.endingTotalReal;
    sumEndingNominal += c.endingTotalNominal;
    sumEndingAfterTaxReal += c.endingAfterTaxReal ?? c.endingTotalReal;
    sumEndingAfterTaxNominal += c.endingAfterTaxNominal ?? c.endingTotalNominal;
    sumEstateTaxReal += c.endingEstateTaxReal ?? 0;
    sumEstateTaxNominal += c.endingEstateTaxNominal ?? 0;
    if (typeof c.wealthAt5YrReal === 'number') {
      sum5YrReal += c.wealthAt5YrReal;
      count5YrReal += 1;
    }
    if (typeof c.wealthAt5YrNominal === 'number') {
      sum5YrNominal += c.wealthAt5YrNominal;
      count5YrNominal += 1;
    }
    if (typeof c.wealthAt10YrReal === 'number') {
      sum10YrReal += c.wealthAt10YrReal;
      count10YrReal += 1;
    }
    if (typeof c.wealthAt10YrNominal === 'number') {
      sum10YrNominal += c.wealthAt10YrNominal;
      count10YrNominal += 1;
    }
    sumMinReal += c.minTotalReal;
    sumTightMonths += c.tightMonths;
    sumMaxDd += c.maxRealPortfolioDrawdown;
    sumUnderwater += c.longestUnderwaterMonths;
    if (
      !c.survived &&
      c.depletionYear !== null &&
      (minDepletionYear === null || c.depletionYear < minDepletionYear)
    ) {
      minDepletionYear = c.depletionYear;
    }
  }

  const denom = cohortCount > 0 ? cohortCount : 1;
  return {
    id: meta.id,
    label: meta.label,
    deploymentStrategy: meta.deploymentStrategy,
    marketTimingStrategy: meta.marketTimingStrategy,
    startYm: cohorts[0]?.startYm ?? '',
    endYm: cohorts[cohorts.length - 1]?.endYm ?? '',
    yearsSimulated: cohorts[0]?.yearsSimulated ?? 0,
    isPartial: false,
    survived,
    depletionYear: survived ? null : minDepletionYear,
    endingTotalReal: sumEndingReal / denom,
    endingTotalNominal: sumEndingNominal / denom,
    endingAfterTaxReal: sumEndingAfterTaxReal / denom,
    endingAfterTaxNominal: sumEndingAfterTaxNominal / denom,
    endingEstateTaxReal: sumEstateTaxReal / denom,
    endingEstateTaxNominal: sumEstateTaxNominal / denom,
    wealthAt5YrReal: count5YrReal > 0 ? sum5YrReal / count5YrReal : null,
    wealthAt5YrNominal: count5YrNominal > 0 ? sum5YrNominal / count5YrNominal : null,
    wealthAt10YrReal: count10YrReal > 0 ? sum10YrReal / count10YrReal : null,
    wealthAt10YrNominal: count10YrNominal > 0 ? sum10YrNominal / count10YrNominal : null,
    minTotalReal: sumMinReal / denom,
    tightMonths: sumTightMonths / denom,
    maxRealPortfolioDrawdown: sumMaxDd / denom,
    longestUnderwaterMonths: sumUnderwater / denom,
    survivalCount,
    cohortCount,
    survivalRate,
    ...(paramsPatch ? { paramsPatch } : {}),
  };
}

export function evaluateStrategiesAcrossAllYears(
  series: MonthlyPoint[],
  baseParams: SimulationParams,
  indexScope: GridIndexScope = 'sp500',
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
  rankingPriority: readonly OptimizerPriorityMetric[] = DEFAULT_OPTIMIZER_PRIORITY,
  startYear?: number,
): YearStrategySummary {
  const minAllowedYear = indexScope === 'sp500' ? 1928 : 1971;
  const effectiveStartYear = Math.max(
    minAllowedYear,
    startYear ?? minAllowedYear,
  );
  const startIndices = baseParams.includePartialHorizon
    ? getAllStartIndices(series, effectiveStartYear)
    : getCompleteStartIndices(series, baseParams.horizonYears, effectiveStartYear);
  const configs = buildDeploymentCombinationConfigs(baseParams);

  const results: YearStrategyResult[] =
    startIndices.length === 0
      ? []
      : configs.map((cfg) => {
          const cohorts = startIndices.map((idx) =>
            simulateCohort(series, idx, cfg.params, dailySeries, {
              nasdaqLookup,
            }),
          );
          return aggregateAllYearsCohorts(
            {
              id: cfg.id,
              label: cfg.label,
              deploymentStrategy: cfg.deploymentStrategy,
              marketTimingStrategy: cfg.marketTimingStrategy,
            },
            cohorts,
            {
              deploymentStrategy: cfg.deploymentStrategy,
              marketTimingStrategy: cfg.marketTimingStrategy,
            },
          );
        });

  const surviving = results
    .filter((r) => r.survived)
    .sort((a, b) =>
      sortSurvivingResults(a, b, rankingPriority, baseParams.endingWealthAfterTax),
    );
  const depleted = results.filter((r) => !r.survived).sort(sortDepletedResults);

  const firstStart = startIndices.length > 0 ? series[startIndices[0]] : null;
  const lastStart =
    startIndices.length > 0 ? series[startIndices[startIndices.length - 1]] : null;
  const eraLabel =
    firstStart && lastStart
      ? `All Eras (${firstStart.year}–${lastStart.year}, ${startIndices.length} cohorts${baseParams.includePartialHorizon ? ', incl. partial' : ''})`
      : `No eras available from ${effectiveStartYear}`;

  return {
    year: firstStart?.year ?? effectiveStartYear,
    startYm: firstStart?.ym ?? `${effectiveStartYear}-01`,
    endYm: results[0]?.endYm ?? '',
    eraLabel,
    yearsSimulated: results[0]?.yearsSimulated ?? baseParams.horizonYears,
    isPartial: false,
    evaluationScope: 'all_years',
    cohortCount: startIndices.length,
    totalCount: results.length,
    survivedCount: surviving.length,
    bestStrategy: surviving[0] ?? null,
    surviving,
    depleted,
  };
}

export function evaluateStrategiesForYear(
  series: MonthlyPoint[],
  year: number,
  baseParams: SimulationParams,
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
  rankingPriority: readonly OptimizerPriorityMetric[] = DEFAULT_OPTIMIZER_PRIORITY,
): YearStrategySummary {
  const startIdx = findStartIndexForYear(series, year);
  const startPt = series[startIdx];
  const configs = buildDeploymentCombinationConfigs(baseParams);

  const results: YearStrategyResult[] = configs.map((cfg) => {
    const cohort = simulateCohort(series, startIdx, cfg.params, dailySeries, {
      nasdaqLookup,
    });
    return {
      id: cfg.id,
      label: cfg.label,
      deploymentStrategy: cfg.deploymentStrategy,
      marketTimingStrategy: cfg.marketTimingStrategy,
      startYm: cohort.startYm,
      endYm: cohort.endYm,
      yearsSimulated: cohort.yearsSimulated,
      isPartial: cohort.isPartial,
      survived: cohort.survived,
      depletionYear: cohort.depletionYear,
      endingTotalReal: cohort.endingTotalReal,
      endingTotalNominal: cohort.endingTotalNominal,
      endingAfterTaxReal: cohort.endingAfterTaxReal,
      endingAfterTaxNominal: cohort.endingAfterTaxNominal,
      endingEstateTaxReal: cohort.endingEstateTaxReal,
      endingEstateTaxNominal: cohort.endingEstateTaxNominal,
      wealthAt5YrReal: cohort.wealthAt5YrReal,
      wealthAt5YrNominal: cohort.wealthAt5YrNominal,
      wealthAt10YrReal: cohort.wealthAt10YrReal,
      wealthAt10YrNominal: cohort.wealthAt10YrNominal,
      minTotalReal: cohort.minTotalReal,
      tightMonths: cohort.tightMonths,
      maxRealPortfolioDrawdown: cohort.maxRealPortfolioDrawdown,
      longestUnderwaterMonths: cohort.longestUnderwaterMonths,
      paramsPatch: {
        deploymentStrategy: cfg.deploymentStrategy,
        marketTimingStrategy: cfg.marketTimingStrategy,
      },
    };
  });

  const surviving = results
    .filter((r) => r.survived)
    .sort((a, b) =>
      sortSurvivingResults(a, b, rankingPriority, baseParams.endingWealthAfterTax),
    );
  const depleted = results.filter((r) => !r.survived).sort(sortDepletedResults);

  const sample = results[0];
  return {
    year: startPt.year,
    startYm: sample?.startYm ?? startPt.ym,
    endYm: sample?.endYm ?? startPt.ym,
    eraLabel: describeHistoricalEra(startPt.year, startPt.ym),
    yearsSimulated: sample?.yearsSimulated ?? 0,
    isPartial: sample?.isPartial ?? false,
    totalCount: results.length,
    survivedCount: surviving.length,
    bestStrategy: surviving[0] ?? null,
    surviving,
    depleted,
  };
}

export function evaluateStrategiesForYears(
  series: MonthlyPoint[],
  selectedYears: readonly number[],
  baseParams: SimulationParams,
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
  rankingPriority: readonly OptimizerPriorityMetric[] = DEFAULT_OPTIMIZER_PRIORITY,
  isAllAvailable = false,
): YearStrategySummary {
  const sortedYears = Array.from(
    new Set(selectedYears.filter((y) => Number.isInteger(y))),
  ).sort((a, b) => a - b);

  if (sortedYears.length === 1) {
    const single = evaluateStrategiesForYear(
      series,
      sortedYears[0],
      baseParams,
      dailySeries,
      nasdaqLookup,
      rankingPriority,
    );
    return {
      ...single,
      selectedYears: [single.year],
      cohortCount: 1,
    };
  }

  const startIndices = getStartIndicesForYears(series, sortedYears);
  const validYears = startIndices.map((idx) => series[idx].year);
  const configs = buildDeploymentCombinationConfigs(baseParams);

  const results: YearStrategyResult[] =
    startIndices.length === 0
      ? []
      : configs.map((cfg) => {
          const cohorts = startIndices.map((idx) =>
            simulateCohort(series, idx, cfg.params, dailySeries, {
              nasdaqLookup,
            }),
          );
          return aggregateAllYearsCohorts(
            {
              id: cfg.id,
              label: cfg.label,
              deploymentStrategy: cfg.deploymentStrategy,
              marketTimingStrategy: cfg.marketTimingStrategy,
            },
            cohorts,
            {
              deploymentStrategy: cfg.deploymentStrategy,
              marketTimingStrategy: cfg.marketTimingStrategy,
            },
          );
        });

  const surviving = results
    .filter((r) => r.survived)
    .sort((a, b) =>
      sortSurvivingResults(a, b, rankingPriority, baseParams.endingWealthAfterTax),
    );
  const depleted = results.filter((r) => !r.survived).sort(sortDepletedResults);

  return {
    year: validYears[0] ?? 1928,
    startYm: validYears[0] ? `${validYears[0]}-01` : '',
    endYm: results[0]?.endYm ?? '',
    eraLabel: formatSelectedYearsLabel(
      validYears,
      baseParams.includePartialHorizon,
      isAllAvailable,
    ),
    yearsSimulated: results[0]?.yearsSimulated ?? baseParams.horizonYears,
    isPartial: false,
    evaluationScope: 'all_years',
    selectedYears: validYears,
    cohortCount: startIndices.length,
    totalCount: results.length,
    survivedCount: surviving.length,
    bestStrategy: surviving[0] ?? null,
    surviving,
    depleted,
  };
}

export function sortSurvivingResults(
  a: YearStrategyResult,
  b: YearStrategyResult,
  priority: readonly OptimizerPriorityMetric[] = DEFAULT_OPTIMIZER_PRIORITY,
  afterTax = false,
): number {
  for (const metric of priority) {
    if (metric === 'wealth') {
      const aWealth = afterTax ? (a.endingAfterTaxReal ?? a.endingTotalReal) : a.endingTotalReal;
      const bWealth = afterTax ? (b.endingAfterTaxReal ?? b.endingTotalReal) : b.endingTotalReal;
      if (bWealth !== aWealth) {
        return bWealth - aWealth;
      }
    } else if (metric === 'min_tight_years') {
      const aTight = a.tightMonths ?? 0;
      const bTight = b.tightMonths ?? 0;
      if (aTight !== bTight) {
        return aTight - bTight;
      }
    }
  }
  if (b.minTotalReal !== a.minTotalReal) {
    return b.minTotalReal - a.minTotalReal;
  }
  return b.maxRealPortfolioDrawdown - a.maxRealPortfolioDrawdown;
}

export function sortDepletedResults(a: YearStrategyResult, b: YearStrategyResult): number {
  if (a.survivalRate !== undefined || b.survivalRate !== undefined) {
    const aRate = a.survivalRate ?? 0;
    const bRate = b.survivalRate ?? 0;
    if (bRate !== aRate) {
      return bRate - aRate;
    }
  }
  const aYear = a.depletionYear ?? -1;
  const bYear = b.depletionYear ?? -1;
  if (bYear !== aYear) {
    return bYear - aYear;
  }
  return b.maxRealPortfolioDrawdown - a.maxRealPortfolioDrawdown;
}

export type StrategyCombinationKey =
  | 'lump_sum__buy_and_hold'
  | 'all_cash__buy_and_hold'
  | 'dca__buy_and_hold'
  | 'drawdown_tranches__buy_and_hold'
  | 'lump_sum__drawdown_exit'
  | 'all_cash__drawdown_exit'
  | 'dca__drawdown_exit'
  | 'drawdown_tranches__drawdown_exit'
  | 'dip_buy_ath_sell';

export const TOP_PER_COMBINATION_LIMIT = 10;

export const STRATEGY_COMBINATION_OPTIONS: ReadonlyArray<{
  key: StrategyCombinationKey;
  label: string;
  deploymentStrategy: DeploymentStrategy;
  marketTimingStrategy: MarketTimingStrategy;
}> = [
  {
    key: 'lump_sum__buy_and_hold',
    label: 'Lump Sum + Buy & Hold',
    deploymentStrategy: 'lump_sum',
    marketTimingStrategy: 'buy_and_hold',
  },
  {
    key: 'all_cash__buy_and_hold',
    label: 'Hold Current + Buy & Hold',
    deploymentStrategy: 'all_cash',
    marketTimingStrategy: 'buy_and_hold',
  },
  {
    key: 'dca__buy_and_hold',
    label: 'DCA + Buy & Hold',
    deploymentStrategy: 'dca',
    marketTimingStrategy: 'buy_and_hold',
  },
  {
    key: 'drawdown_tranches__buy_and_hold',
    label: 'DCA + Dip Accel + Buy & Hold',
    deploymentStrategy: 'drawdown_tranches',
    marketTimingStrategy: 'buy_and_hold',
  },
  {
    key: 'lump_sum__drawdown_exit',
    label: 'Lump Sum + Drawdown Exit',
    deploymentStrategy: 'lump_sum',
    marketTimingStrategy: 'drawdown_exit',
  },
  {
    key: 'all_cash__drawdown_exit',
    label: 'Hold Current + Drawdown Exit',
    deploymentStrategy: 'all_cash',
    marketTimingStrategy: 'drawdown_exit',
  },
  {
    key: 'dca__drawdown_exit',
    label: 'DCA + Drawdown Exit',
    deploymentStrategy: 'dca',
    marketTimingStrategy: 'drawdown_exit',
  },
  {
    key: 'drawdown_tranches__drawdown_exit',
    label: 'DCA + Dip Accel + Drawdown Exit',
    deploymentStrategy: 'drawdown_tranches',
    marketTimingStrategy: 'drawdown_exit',
  },
  {
    key: 'dip_buy_ath_sell',
    label: 'Dip Buy → ATH Sell',
    deploymentStrategy: 'lump_sum',
    marketTimingStrategy: 'dip_buy_ath_sell',
  },
];

export function getStrategyCombinationKey(
  deploymentStrategy: DeploymentStrategy,
  marketTimingStrategy: MarketTimingStrategy,
): StrategyCombinationKey {
  if (marketTimingStrategy === 'dip_buy_ath_sell') {
    return 'dip_buy_ath_sell';
  }
  return `${deploymentStrategy}__${marketTimingStrategy}` as StrategyCombinationKey;
}

export interface RankedSurvivingResult {
  row: YearStrategyResult;
  overallRank: number;
  isLowerBound: boolean;
}

/**
 * Merges per-combination Top-10 buffers and returns either the overall Top 10
 * or the Top 10 for a selected combination while preserving each row's overall rank.
 */
export function rankFilteredSurvivingResults(
  survivingByCombo: Record<string, YearStrategyResult[]>,
  survivedCountByCombo: Record<string, number>,
  filter: 'all' | StrategyCombinationKey,
  priority: readonly OptimizerPriorityMetric[] = DEFAULT_OPTIMIZER_PRIORITY,
  afterTax = false,
): RankedSurvivingResult[] {
  const merged = Object.values(survivingByCombo).flat();
  if (merged.length === 0) return [];

  const sortedMerged = [...merged].sort((a, b) =>
    sortSurvivingResults(a, b, priority, afterTax),
  );

  if (filter === 'all') {
    return sortedMerged
      .slice(0, TOP_PER_COMBINATION_LIMIT)
      .map((row, idx) => ({
        row,
        overallRank: idx + 1,
        isLowerBound: false,
      }));
  }

  const comboRows = [...(survivingByCombo[filter] ?? [])]
    .sort((a, b) => sortSurvivingResults(a, b, priority, afterTax))
    .slice(0, TOP_PER_COMBINATION_LIMIT);

  const rankById = new Map<string, number>();
  sortedMerged.forEach((item, idx) => {
    rankById.set(item.id, idx + 1);
  });

  const cappedOtherCombos = Object.entries(survivedCountByCombo)
    .filter(
      ([key, count]) =>
        key !== filter &&
        count > TOP_PER_COMBINATION_LIMIT &&
        (survivingByCombo[key]?.length ?? 0) >= TOP_PER_COMBINATION_LIMIT,
    )
    .map(([key]) => {
      const sortedOther = [...(survivingByCombo[key] ?? [])].sort((a, b) =>
        sortSurvivingResults(a, b, priority, afterTax),
      );
      return sortedOther[TOP_PER_COMBINATION_LIMIT - 1];
    })
    .filter((item): item is YearStrategyResult => item !== undefined);

  return comboRows.map((row) => {
    const overallRank = rankById.get(row.id) ?? 1;
    const isLowerBound = cappedOtherCombos.some(
      (tenthItem) => sortSurvivingResults(tenthItem, row, priority, afterTax) < 0,
    );
    return { row, overallRank, isLowerBound };
  });
}

export interface SortedCombinationFilterOption {
  key: StrategyCombinationKey;
  label: string;
  deploymentStrategy: DeploymentStrategy;
  marketTimingStrategy: MarketTimingStrategy;
  count: number;
  bestRank: number | null;
  isLowerBound: boolean;
}

/**
 * Returns the 9 Strategy + Exit Strategy filter options sorted by the highest
 * (best) overall rank achieved by each combination (combinations with no
 * surviving entries placed last in their default order).
 */
export function getSortedCombinationFilterOptions(
  survivingByCombo: Record<string, YearStrategyResult[]>,
  survivedCountByCombo: Record<string, number>,
  priority: readonly OptimizerPriorityMetric[] = DEFAULT_OPTIMIZER_PRIORITY,
  afterTax = false,
): SortedCombinationFilterOption[] {
  return STRATEGY_COMBINATION_OPTIONS.map((opt, origIdx) => {
    const bestEntry = rankFilteredSurvivingResults(
      survivingByCombo,
      survivedCountByCombo,
      opt.key,
      priority,
      afterTax,
    )[0];
    const count =
      survivedCountByCombo[opt.key] ?? (survivingByCombo[opt.key]?.length ?? 0);
    return {
      key: opt.key,
      label: opt.label,
      deploymentStrategy: opt.deploymentStrategy,
      marketTimingStrategy: opt.marketTimingStrategy,
      count,
      bestRank: bestEntry ? bestEntry.overallRank : null,
      isLowerBound: bestEntry ? bestEntry.isLowerBound : false,
      origIdx,
    };
  })
    .sort((a, b) => {
      if (a.bestRank !== null && b.bestRank !== null) {
        if (a.bestRank !== b.bestRank) return a.bestRank - b.bestRank;
        return a.origIdx - b.origIdx;
      }
      if (a.bestRank !== null) return -1;
      if (b.bestRank !== null) return 1;
      return a.origIdx - b.origIdx;
    })
    .map(({ origIdx: _origIdx, ...option }) => option);
}

export interface GridSearchEntry {
  id: string;
  label: string;
  deploymentStrategy: DeploymentStrategy;
  marketTimingStrategy: MarketTimingStrategy;
  patch: Partial<SimulationParams>;
}

function formatGridEntryLabel(p: SimulationParams): string {
  const eqPct = Math.round(p.equityTargetPct * 100);
  const day1Pct = Math.round(p.day1EquityPct * 100);
  const ndxPct = Math.round(p.nasdaqEquityPct * 100);
  const splitTag =
    ndxPct === 0
      ? ''
      : ndxPct === 100
        ? ' [100% NDX]'
        : ` [${100 - ndxPct}/${ndxPct} S&P/NDX]`;

  const waitTag =
    p.deploymentStrategy !== 'all_cash' && p.initialWaitMonths > 0
      ? `, wait ${p.initialWaitMonths}m`
      : '';
  let depLabel: string;
  switch (p.deploymentStrategy) {
    case 'lump_sum':
      depLabel = `Lump Sum (${eqPct}% Eq${waitTag})`;
      break;
    case 'all_cash':
      depLabel = `Hold Current`;
      break;
    case 'dca':
      depLabel = `DCA (${day1Pct}%→${eqPct}%, ${p.dcaMonths}m${p.dcaStepMonths > 1 ? `/${p.dcaStepMonths}m` : ''}${waitTag})`;
      break;
    case 'drawdown_tranches':
      depLabel = `DCA+Dip (${day1Pct}%→${eqPct}%, ${p.dcaMonths}m${p.dcaStepMonths > 1 ? `/${p.dcaStepMonths}m` : ''}${waitTag})`;
      break;
  }

  const rebTag =
    eqPct > 0 &&
    eqPct < 100 &&
    p.marketTimingStrategy !== 'dip_buy_ath_sell' &&
    !(p.deploymentStrategy === 'all_cash' && p.marketTimingStrategy === 'buy_and_hold')
      ? p.rebalanceMode === 'annual'
        ? ' · Annual Reb'
        : p.rebalanceMode === 'threshold'
          ? ' · 5% Drift'
          : ' · No Reb'
      : '';

  if (p.marketTimingStrategy === 'buy_and_hold') {
    const showSplit = !(p.deploymentStrategy === 'all_cash' && p.currentEquityPct <= 0);
    return `${depLabel}${showSplit ? splitTag : ''}${rebTag} + Buy & Hold`;
  }

  const idx = p.athTriggerIndex === 'nasdaq' ? 'NDX' : 'S&P';
  const ref = p.drawdownReference === 'local_peak' ? 'Peak' : 'ATH';

  if (p.marketTimingStrategy === 'dip_buy_ath_sell') {
    return `Dip Buy (-15/-30/-40%) → ${ref} Sell (${eqPct}% Eq${splitTag}, ${idx})`;
  }

  const dropPct = Math.round(p.drawdownExitDropPct * 100);
  const spreadStepPart =
    p.drawdownExitSpreadStepMonths > 1
      ? `@${p.drawdownExitSpreadStepMonths}m`
      : '';
  const spreadPart =
    getDrawdownExitTotalTranches(p) > 1
      ? `/${p.drawdownExitSpreadMonths}m${spreadStepPart}`
      : '';
  return `${depLabel}${splitTag}${rebTag} + Sell -${dropPct}% ${ref} (${p.drawdownExitReentryMonths}m${spreadPart}, ${idx})`;
}

export function buildDeploymentGridEntries(
  baseParams: SimulationParams,
  year: number,
  indexScope: GridIndexScope = 'both',
): GridSearchEntry[] {
  const entries: GridSearchEntry[] = [];
  const seen = new Set<string>();

  const addEntry = (patch: Partial<SimulationParams>) => {
    const merged: SimulationParams = { ...baseParams, ...patch };
    const dep = merged.deploymentStrategy;
    const timing = merged.marketTimingStrategy;

    // Canonical deduplication key covering only sliders relevant to this (dep, timing) pair
    const parts: string[] = [timing];
    if (timing !== 'dip_buy_ath_sell') {
      parts.push(dep);
    }
    if (dep !== 'all_cash' || timing !== 'buy_and_hold') {
      parts.push(`eq:${Math.round(merged.equityTargetPct * 100)}`);
    }
    if (!(dep === 'all_cash' && timing === 'buy_and_hold' && merged.currentEquityPct <= 0)) {
      parts.push(`ndx:${Math.round(merged.nasdaqEquityPct * 100)}`);
    }
    if (
      merged.equityTargetPct > 0 &&
      merged.equityTargetPct < 1 &&
      timing !== 'dip_buy_ath_sell' &&
      !(dep === 'all_cash' && timing === 'buy_and_hold')
    ) {
      parts.push(`reb:${merged.rebalanceMode}`);
    }
    if (timing !== 'dip_buy_ath_sell' && dep !== 'all_cash') {
      parts.push(`iw:${merged.initialWaitMonths}`);
    }
    if (
      timing !== 'dip_buy_ath_sell' &&
      (dep === 'dca' || dep === 'drawdown_tranches')
    ) {
      parts.push(`d1:${Math.round(merged.day1EquityPct * 100)}`);
    }
    if (timing !== 'dip_buy_ath_sell' && (dep === 'dca' || dep === 'drawdown_tranches')) {
      parts.push(`dca:${merged.dcaMonths}`, `dcas:${merged.dcaStepMonths}`);
    }
    if (timing !== 'buy_and_hold') {
      parts.push(`idx:${merged.athTriggerIndex}`, `ref:${merged.drawdownReference}`);
    }
    if (timing === 'drawdown_exit') {
      const totalTranches = getDrawdownExitTotalTranches(merged);
      parts.push(
        `drop:${Math.round(merged.drawdownExitDropPct * 100)}`,
        `wait:${merged.drawdownExitReentryMonths}`,
        ...(totalTranches <= 1
          ? ['spr:1']
          : [
              `spr:${merged.drawdownExitSpreadMonths}`,
              `sprs:${merged.drawdownExitSpreadStepMonths}`,
            ]),
      );
    }

    const key = parts.join('|');
    if (seen.has(key)) return;
    seen.add(key);

    entries.push({
      id: `grid_${entries.length}_${key}`,
      label: formatGridEntryLabel(merged),
      deploymentStrategy: dep,
      marketTimingStrategy: timing,
      patch,
    });
  };

  const p1NdxPct =
    indexScope === 'sp500'
      ? 0
      : indexScope === 'nasdaq'
        ? 1
        : baseParams.nasdaqEquityPct;
  const p1TriggerIdx: AthTriggerIndex =
    indexScope === 'sp500'
      ? 'sp500'
      : indexScope === 'nasdaq'
        ? 'nasdaq'
        : baseParams.athTriggerIndex;

  // Phase 1: Always evaluate the user's current slider values first (9 baseline combos)
  for (const cfg of buildDeploymentCombinationConfigs(baseParams)) {
    addEntry({
      deploymentStrategy: cfg.deploymentStrategy,
      marketTimingStrategy: cfg.marketTimingStrategy,
      equityTargetPct: baseParams.equityTargetPct,
      nasdaqEquityPct: p1NdxPct,
      rebalanceMode: baseParams.rebalanceMode,
      initialWaitMonths: baseParams.initialWaitMonths,
      day1EquityPct: baseParams.day1EquityPct,
      dcaMonths: baseParams.dcaMonths,
      dcaStepMonths: baseParams.dcaStepMonths,
      drawdownExitDropPct: baseParams.drawdownExitDropPct,
      drawdownExitReentryMonths: baseParams.drawdownExitReentryMonths,
      drawdownExitSpreadMonths: baseParams.drawdownExitSpreadMonths,
      drawdownExitSpreadStepMonths: baseParams.drawdownExitSpreadStepMonths,
      athTriggerIndex: p1TriggerIdx,
      drawdownReference: baseParams.drawdownReference,
    });
  }
  const baselineCount = entries.length;

  const allEquityTargets = Array.from({ length: 21 }, (_, i) => Number((i * 0.05).toFixed(2)));
  const athIndices: AthTriggerIndex[] =
    indexScope === 'sp500'
      ? ['sp500']
      : indexScope === 'nasdaq'
        ? ['nasdaq']
        : year >= 1971
          ? ['sp500', 'nasdaq']
          : ['sp500'];
  const peakRefs: DrawdownReference[] = ['ath', 'local_peak'];
  const p2Splits =
    indexScope === 'sp500'
      ? [0]
      : indexScope === 'nasdaq'
        ? [1]
        : year >= 1971
          ? [0, 0.25, 0.5, 0.75, 1.0]
          : [0];
  const p34Splits =
    indexScope === 'sp500'
      ? [0]
      : indexScope === 'nasdaq'
        ? [1]
        : year >= 1971
          ? [0, 0.5, 1.0]
          : [0];
  const allRebModes: RebalanceMode[] = ['annual', 'threshold', 'none'];
  const getRebModes = (eqPct: number): RebalanceMode[] =>
    eqPct > 0 && eqPct < 1 ? allRebModes : [baseParams.rebalanceMode];
  const getP4RebModes = (eqPct: number): RebalanceMode[] =>
    eqPct > 0 && eqPct < 1 ? ['annual', 'none'] : [baseParams.rebalanceMode];

  // Phase 2: Buy & Hold + Dip Buy -> ATH Sell across all relevant sliders
  const lumpSumWaitOptions = [0, 1, 2, 3, 4, 5, 6];
  for (const equityTargetPct of allEquityTargets) {
    for (const nasdaqEquityPct of p2Splits) {
      for (const rebalanceMode of getRebModes(equityTargetPct)) {
        for (const initialWaitMonths of lumpSumWaitOptions) {
          addEntry({
            deploymentStrategy: 'lump_sum',
            marketTimingStrategy: 'buy_and_hold',
            equityTargetPct,
            nasdaqEquityPct,
            rebalanceMode,
            initialWaitMonths,
          });
        }
      }
    }
  }
  for (const nasdaqEquityPct of p2Splits) {
    addEntry({
      deploymentStrategy: 'all_cash',
      marketTimingStrategy: 'buy_and_hold',
      nasdaqEquityPct,
    });
  }
  for (const equityTargetPct of allEquityTargets) {
    for (const nasdaqEquityPct of p2Splits) {
      for (const athTriggerIndex of athIndices) {
        for (const drawdownReference of peakRefs) {
          addEntry({
            deploymentStrategy: 'lump_sum',
            marketTimingStrategy: 'dip_buy_ath_sell',
            equityTargetPct,
            nasdaqEquityPct,
            athTriggerIndex,
            drawdownReference,
          });
        }
      }
    }
  }

  const dcaEqTargets = [0.2, 0.4, 0.6, 0.75, 0.8, 1.0];
  const day1Options = [0, 0.2, 0.4, 0.6, 0.8, 1.0];
  const dcaWindowOptions = [6, 12, 24, 36, 48];
  const dcaStepOptions = [1, 3, 6, 12];
  const p2WaitOptions = [0, 3, 6];
  for (const dep of ['dca', 'drawdown_tranches'] as const) {
    for (const equityTargetPct of dcaEqTargets) {
      for (const nasdaqEquityPct of p34Splits) {
        for (const rebalanceMode of getRebModes(equityTargetPct)) {
          for (const initialWaitMonths of p2WaitOptions) {
            for (const day1EquityPct of day1Options) {
              for (const dcaMonths of dcaWindowOptions) {
                for (const dcaStepMonths of dcaStepOptions) {
                  if (dcaStepMonths > dcaMonths) continue;
                  addEntry({
                    deploymentStrategy: dep,
                    marketTimingStrategy: 'buy_and_hold',
                    equityTargetPct,
                    nasdaqEquityPct,
                    rebalanceMode,
                    initialWaitMonths,
                    day1EquityPct,
                    dcaMonths,
                    dcaStepMonths,
                  });
                }
              }
            }
          }
        }
      }
    }
  }

  // Phase 3: Lump Sum & Hold Current with Drawdown Exit across exit sliders
  const exitEqTargets = [0.2, 0.4, 0.6, 0.8, 1.0];
  const exitDrops = [0.05, 0.1, 0.15, 0.2, 0.3, 0.4];
  const exitWaits = [1, 3, 6, 12, 24, 36];
  const exitSpreadPairs: Array<[number, number]> = [
    [1, 1],
    [6, 1],
    [6, 3],
    [12, 1],
    [12, 3],
    [12, 6],
  ];
  for (const dep of ['lump_sum', 'all_cash'] as const) {
    const p3Waits = dep === 'lump_sum' ? [0, 3, 6] : [0];
    for (const equityTargetPct of exitEqTargets) {
      for (const nasdaqEquityPct of p34Splits) {
        for (const rebalanceMode of getRebModes(equityTargetPct)) {
          for (const initialWaitMonths of p3Waits) {
            for (const drawdownExitDropPct of exitDrops) {
              for (const drawdownExitReentryMonths of exitWaits) {
                for (const [drawdownExitSpreadMonths, drawdownExitSpreadStepMonths] of exitSpreadPairs) {
                  for (const athTriggerIndex of athIndices) {
                    for (const drawdownReference of peakRefs) {
                      addEntry({
                        deploymentStrategy: dep,
                        marketTimingStrategy: 'drawdown_exit',
                        equityTargetPct,
                        nasdaqEquityPct,
                        rebalanceMode,
                        initialWaitMonths,
                        drawdownExitDropPct,
                        drawdownExitReentryMonths,
                        drawdownExitSpreadMonths,
                        drawdownExitSpreadStepMonths,
                        athTriggerIndex,
                        drawdownReference,
                      });
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // Phase 4: DCA, DCA+Dip with Drawdown Exit
  const p4EqTargets = [0.4, 0.6, 0.8, 1.0];
  const p4Day1Options = [0, 0.4, 0.8];
  const p4Drops = [0.1, 0.2, 0.3];
  const p4Waits = [3, 6, 12];
  const p4InitialWaits = [0, 6];
  const p4SpreadPairs: Array<[number, number]> = [
    [1, 1],
    [6, 1],
    [6, 3],
  ];
  for (const dep of ['dca', 'drawdown_tranches'] as const) {
    for (const equityTargetPct of p4EqTargets) {
      for (const nasdaqEquityPct of p34Splits) {
        for (const rebalanceMode of getP4RebModes(equityTargetPct)) {
          for (const initialWaitMonths of p4InitialWaits) {
            for (const day1EquityPct of p4Day1Options) {
              for (const dcaMonths of [12, 24, 48]) {
                for (const dcaStepMonths of [1, 12]) {
                  for (const drawdownExitDropPct of p4Drops) {
                    for (const drawdownExitReentryMonths of p4Waits) {
                      for (const [drawdownExitSpreadMonths, drawdownExitSpreadStepMonths] of p4SpreadPairs) {
                        for (const athTriggerIndex of athIndices) {
                          for (const drawdownReference of peakRefs) {
                            addEntry({
                              deploymentStrategy: dep,
                              marketTimingStrategy: 'drawdown_exit',
                              equityTargetPct,
                              nasdaqEquityPct,
                              rebalanceMode,
                              initialWaitMonths,
                              day1EquityPct,
                              dcaMonths,
                              dcaStepMonths,
                              drawdownExitDropPct,
                              drawdownExitReentryMonths,
                              drawdownExitSpreadMonths,
                              drawdownExitSpreadStepMonths,
                              athTriggerIndex,
                              drawdownReference,
                            });
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  const baselineEntries = entries.slice(0, baselineCount);
  const queues = new Map<StrategyCombinationKey, GridSearchEntry[]>();
  for (const opt of STRATEGY_COMBINATION_OPTIONS) {
    queues.set(opt.key, []);
  }
  for (let i = baselineCount; i < entries.length; i += 1) {
    const entry = entries[i];
    const key = getStrategyCombinationKey(
      entry.deploymentStrategy,
      entry.marketTimingStrategy,
    );
    queues.get(key)?.push(entry);
  }

  const interleavedEntries: GridSearchEntry[] = [];
  const comboQueues = STRATEGY_COMBINATION_OPTIONS.map(
    (opt) => queues.get(opt.key) ?? [],
  );
  const maxQueueLen = comboQueues.reduce(
    (max, q) => Math.max(max, q.length),
    0,
  );
  for (let round = 0; round < maxQueueLen; round += 1) {
    for (const q of comboQueues) {
      if (round < q.length) {
        interleavedEntries.push(q[round]);
      }
    }
  }

  return [...baselineEntries, ...interleavedEntries];
}

export function evaluateGridEntry(
  series: MonthlyPoint[],
  year: number,
  baseParams: SimulationParams,
  entry: GridSearchEntry,
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
): YearStrategyResult {
  const startIdx = findStartIndexForYear(series, year);
  const cohort = simulateCohort(
    series,
    startIdx,
    { ...baseParams, ...entry.patch },
    dailySeries,
    { nasdaqLookup },
  );
  return {
    id: entry.id,
    label: entry.label,
    deploymentStrategy: entry.deploymentStrategy,
    marketTimingStrategy: entry.marketTimingStrategy,
    startYm: cohort.startYm,
    endYm: cohort.endYm,
    yearsSimulated: cohort.yearsSimulated,
    isPartial: cohort.isPartial,
    survived: cohort.survived,
    depletionYear: cohort.depletionYear,
    endingTotalReal: cohort.endingTotalReal,
    endingTotalNominal: cohort.endingTotalNominal,
    endingAfterTaxReal: cohort.endingAfterTaxReal,
    endingAfterTaxNominal: cohort.endingAfterTaxNominal,
    endingEstateTaxReal: cohort.endingEstateTaxReal,
    endingEstateTaxNominal: cohort.endingEstateTaxNominal,
    wealthAt5YrReal: cohort.wealthAt5YrReal,
    wealthAt5YrNominal: cohort.wealthAt5YrNominal,
    wealthAt10YrReal: cohort.wealthAt10YrReal,
    wealthAt10YrNominal: cohort.wealthAt10YrNominal,
    minTotalReal: cohort.minTotalReal,
    tightMonths: cohort.tightMonths,
    maxRealPortfolioDrawdown: cohort.maxRealPortfolioDrawdown,
    longestUnderwaterMonths: cohort.longestUnderwaterMonths,
    paramsPatch: entry.patch,
  };
}

export function evaluateGridEntryAllYears(
  series: MonthlyPoint[],
  baseParams: SimulationParams,
  entry: GridSearchEntry,
  startIndices: number[],
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
): YearStrategyResult {
  const mergedParams = { ...baseParams, ...entry.patch };
  const cohorts = startIndices.map((idx) =>
    simulateCohort(series, idx, mergedParams, dailySeries, { nasdaqLookup }),
  );
  return aggregateAllYearsCohorts(
    {
      id: entry.id,
      label: entry.label,
      deploymentStrategy: entry.deploymentStrategy,
      marketTimingStrategy: entry.marketTimingStrategy,
    },
    cohorts,
    entry.patch,
  );
}

export function evaluateGridEntryForYears(
  series: MonthlyPoint[],
  baseParams: SimulationParams,
  entry: GridSearchEntry,
  startIndices: number[],
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
): YearStrategyResult {
  if (startIndices.length === 1) {
    const year = series[startIndices[0]]?.year ?? 1928;
    return evaluateGridEntry(
      series,
      year,
      baseParams,
      entry,
      dailySeries,
      nasdaqLookup,
    );
  }
  return evaluateGridEntryAllYears(
    series,
    baseParams,
    entry,
    startIndices,
    dailySeries,
    nasdaqLookup,
  );
}

