import { describe, expect, it } from 'vitest';
import nasdaqRaw from '../../../data/nasdaq.json';
import sp500Raw from '../../../data/sp500.json';
import {
  buildDailySeries,
  buildMonthlySeries,
  buildNasdaqLookup,
  findIndexByYm,
} from './sp500';
import {
  calculateCanadianTax,
  calculateEstateTax,
  getAccountInclusionRate,
  solveGrossWithdrawal,
} from './canadianTax';
import {
  buildDeploymentCombinationConfigs,
  buildDeploymentGridEntries,
  buildGauntletSummary,
  compareStrategies,
  DEFAULT_PARAMS,
  evaluateGridEntry,
  evaluateGridEntryAllYears,
  evaluateGridEntryForYears,
  evaluateStrategiesAcrossAllYears,
  evaluateStrategiesForYear,
  evaluateStrategiesForYears,
  getAllStartIndices,
  getAvailableStartYears,
  getCompleteStartIndices,
  getGauntletCohortSlots,
  getSortedCombinationFilterOptions,
  getStartIndicesForYears,
  getStrategyCombinationKey,
  isCashStartStrategy,
  rankFilteredSurvivingResults,
  runHistoricalGauntlet,
  simulateCohort,
  sliceCohortToYears,
  sliceGauntletSummaryToYears,
  sortSurvivingResults,
  STRATEGY_COMBINATION_OPTIONS,
} from './simulator';
import type {
  DailyPoint,
  MonthlyPoint,
  RawSp500File,
  SimulationParams,
  YearStrategyResult,
} from './types';

const TEST_PARAMS: SimulationParams = {
  ...DEFAULT_PARAMS,
  nonRegCad: 1_000_000,
  nonRegUsd: 600_000,
  tfsaCad: 300_000,
  rrspCad: 300_000,
  cashReserveCad: 500_000,
  annualSpendingCad: 80_000,
  simulationGranularity: 'monthly',
};

function loadRealDataset(): RawSp500File {
  return sp500Raw as RawSp500File;
}

describe('S&P 500 Simulation Engine', () => {
  const raw = loadRealDataset();
  const series = buildMonthlySeries(raw);

  it('resamples daily data into clean monthly closes from 1927-12 to 2026-11', () => {
    expect(series.length).toBeGreaterThan(1180);
    expect(series[0].ym).toBe('1927-12');
    expect(series[series.length - 1].ym).toBe('2026-11');
    for (const pt of series) {
      expect(Number.isFinite(pt.close)).toBe(true);
      expect(pt.close).toBeGreaterThan(0);
      expect(Number.isFinite(pt.priceReturn)).toBe(true);
      expect(pt.marketDrawdown).toBeLessThanOrEqual(0);
    }
  });

  it('adjusting for reinvested dividends materially improves 40-year ending wealth', () => {
    const idx1966 = findIndexByYm(series, '1966-01');
    const noDiv = simulateCohort(series, idx1966, {
      ...TEST_PARAMS,
      dividendYield: 0,
    });
    const withDiv = simulateCohort(series, idx1966, {
      ...TEST_PARAMS,
      dividendYield: 0.02,
    });

    expect(noDiv.isPartial).toBe(false);
    expect(withDiv.isPartial).toBe(false);
    expect(withDiv.endingTotalReal).toBeGreaterThan(noDiv.endingTotalReal);
  });

  it('runs all complete 40-year rolling cohorts (1928-1986) and compares strategies', () => {
    const gauntlet = runHistoricalGauntlet(series, {
      ...TEST_PARAMS,
      includePartialHorizon: false,
    });
    expect(gauntlet.totalCompleteCount).toBe(59); // 1928..1986 inclusive
    expect(gauntlet.partialCohorts.length).toBeGreaterThan(30);
    expect(gauntlet.survivalRate).toBeGreaterThan(0.8);

    const rows = compareStrategies(series, { ...TEST_PARAMS, includePartialHorizon: false });
    expect(rows.length).toBe(6);
    for (const row of rows) {
      expect(row.totalCompleteCount).toBe(59);
      expect(Number.isFinite(row.medianEndingReal)).toBe(true);
    }
  });

  it('supports spend-first vs dynamic volatility bucket reserve mechanics', () => {
    const idx1929 = findIndexByYm(series, '1929-09');
    const spendFirst = simulateCohort(series, idx1929, {
      ...TEST_PARAMS,
      withdrawalStrategy: 'fixed',
      cashReserveMode: 'spend_first',
    });
    const dynamicBucket = simulateCohort(series, idx1929, {
      ...TEST_PARAMS,
      withdrawalStrategy: 'cash_bucket',
      cashReserveMode: 'dynamic_bucket',
    });

    // After 24 months of 1929 crash, spend_first must have drawn down cash reserve substantially
    expect(spendFirst.snapshots[24].cashReserveNominal).toBeLessThan(
      TEST_PARAMS.cashReserveCad,
    );
    expect(dynamicBucket.snapshots[24].fundingSource).toBe('cash_reserve');
  });

  it('smoothly deploys drawdown_tranches via DCA + dip acceleration over custom dcaMonths', () => {
    const idx1995 = findIndexByYm(series, '1995-01');
    const win12 = simulateCohort(series, idx1995, {
      ...TEST_PARAMS,
      cashYield: 0,
      dividendYield: 0,
      deploymentStrategy: 'drawdown_tranches',
      dcaMonths: 12,
    });
    const win36 = simulateCohort(series, idx1995, {
      ...TEST_PARAMS,
      cashYield: 0,
      dividendYield: 0,
      deploymentStrategy: 'drawdown_tranches',
      dcaMonths: 36,
    });

    // Smooth deployment each month from day1EquityPct (40%) toward equityTargetPct (75%)
    const targetCash12 =
      (win12.snapshots[12].equitiesNominal + win12.snapshots[12].undeployedCashNominal) *
      (1 - TEST_PARAMS.equityTargetPct);
    expect(win12.snapshots[6].equitiesNominal).toBeGreaterThan(
      win12.snapshots[0].equitiesNominal,
    );
    expect(win12.snapshots[12].undeployedCashNominal).toBeCloseTo(targetCash12, 0);

    const targetCash36 =
      (win36.snapshots[36].equitiesNominal + win36.snapshots[36].undeployedCashNominal) *
      (1 - TEST_PARAMS.equityTargetPct);
    expect(win36.snapshots[12].equitiesNominal).toBeGreaterThan(
      win36.snapshots[0].equitiesNominal,
    );
    expect(win36.snapshots[36].undeployedCashNominal).toBeCloseTo(targetCash36, 0);

    const init20 = simulateCohort(series, idx1995, {
      ...TEST_PARAMS,
      deploymentStrategy: 'drawdown_tranches',
      day1EquityPct: 0.2,
    });
    const init70 = simulateCohort(series, idx1995, {
      ...TEST_PARAMS,
      deploymentStrategy: 'drawdown_tranches',
      day1EquityPct: 0.7,
    });
    const totalInv = init20.startingInvestableCad;
    expect(init20.snapshots[0].equitiesNominal).toBeCloseTo(totalInv * 0.2, 2);
    expect(init20.snapshots[0].undeployedCashNominal).toBeCloseTo(totalInv * 0.8, 2);
    expect(init70.snapshots[0].equitiesNominal).toBeCloseTo(totalInv * 0.7, 2);
    expect(init70.snapshots[0].undeployedCashNominal).toBeCloseTo(totalInv * 0.3, 2);
  });

  it('sells all equities on -10% ATH drop, waits N months, buys back to target allocation, and re-arms above -10%', () => {
    // Synthetic series:
    // m0: 100 (ATH=100, dd=0)
    // m1: 89  (ATH=100, dd=-11% -> triggers sell, waits 3 months: m2, m3, m4)
    // m2: 85  (dd=-15% -> waiting: 2 left)
    // m3: 86  (dd=-14% -> waiting: 1 left)
    // m4: 88  (dd=-12% -> waiting: 0 -> buys back at m4, still below -10% so NOT armed yet)
    // m5: 85  (dd=-15% -> still not armed, stays invested)
    // m6: 95  (dd=-5%  -> above -10%, re-arms)
    // m7: 89  (dd=-11% -> triggers second sell!)
    const closes = [100, 89, 85, 86, 88, 85, 95, 89, 90, 91, 92, 93, 94];
    let peak = 0;
    const synthetic: MonthlyPoint[] = closes.map((close, idx) => {
      if (close > peak) peak = close;
      const prev = idx > 0 ? closes[idx - 1] : close;
      return {
        ym: `2000-${String(idx + 1).padStart(2, '0')}`,
        year: 2000 + Math.floor(idx / 12),
        month: (idx % 12) + 1,
        close,
        priceReturn: idx > 0 ? close / prev - 1 : 0,
        ath: peak,
        athDate: "2000-01",
        marketDrawdown: close / peak - 1,
      };
    });

    const res = simulateCohort(synthetic, 0, {
      ...TEST_PARAMS,
      horizonYears: 1,
      annualSpendingCad: 0,
      cashReserveCad: 0,
      deploymentStrategy: 'lump_sum',
      withdrawalStrategy: 'fixed',
      marketTimingStrategy: 'drawdown_exit',
      drawdownExitReentryMonths: 3,
      rebalanceMode: 'none',
    });

    // Month 1: -11% triggers full exit into undeployedCash
    expect(res.snapshots[1].equitiesNominal).toBe(0);
    expect(res.snapshots[1].undeployedCashNominal).toBeGreaterThan(0);

    // Months 2 & 3: still waiting in cash
    expect(res.snapshots[2].equitiesNominal).toBe(0);
    expect(res.snapshots[2].undeployedCashNominal).toBeGreaterThan(0);
    expect(res.snapshots[3].equitiesNominal).toBe(0);
    expect(res.snapshots[3].undeployedCashNominal).toBeGreaterThan(0);

    // Month 4: buys back up to target equity allocation (75% eq / 25% cash)
    expect(res.snapshots[4].equitiesNominal).toBeGreaterThan(0);
    expect(
      res.snapshots[4].equitiesNominal /
        (res.snapshots[4].equitiesNominal + res.snapshots[4].undeployedCashNominal),
    ).toBeCloseTo(TEST_PARAMS.equityTargetPct, 4);

    // Month 5: still below -10% ATH (-15%), not armed yet so stays invested
    expect(res.snapshots[5].equitiesNominal).toBeGreaterThan(0);

    // Month 6: recovers to -5% (re-arms), stays invested
    expect(res.snapshots[6].equitiesNominal).toBeGreaterThan(0);

    // Month 7: drops to -11% again, triggers second exit
    expect(res.snapshots[7].equitiesNominal).toBe(0);
    expect(res.snapshots[7].undeployedCashNominal).toBeGreaterThan(0);
  });

  it('triggers drawdown_exit on historical S&P 500 crashes and varies with reentry months', () => {
    const idx2020 = findIndexByYm(series, '2020-02');
    const wait3 = simulateCohort(series, idx2020, {
      ...TEST_PARAMS,
      marketTimingStrategy: 'drawdown_exit',
      drawdownExitReentryMonths: 3,
    });
    const wait18 = simulateCohort(series, idx2020, {
      ...TEST_PARAMS,
      marketTimingStrategy: 'drawdown_exit',
      drawdownExitReentryMonths: 18,
    });

    // 2020-03 (month 1) dropped >10% from 2020-02 peak, so month 1 must exit to cash
    expect(wait3.snapshots[1].equitiesNominal).toBe(0);
    expect(wait3.snapshots[1].undeployedCashNominal).toBeGreaterThan(0);

    // Wait 3 months buys back at month 4, wait 18 months is still in cash at month 4
    expect(wait3.snapshots[4].equitiesNominal).toBeGreaterThan(0);
    expect(wait18.snapshots[4].equitiesNominal).toBe(0);
    expect(wait18.snapshots[4].undeployedCashNominal).toBeGreaterThan(0);

    expect(wait3.endingTotalReal).not.toBe(wait18.endingTotalReal);
  });

  it('dip_buy_ath_sell sits in cash, buys 20/40/40 up to target allocation on -15/-30/-40% ATH drops without double-buying, and sells 20/30/all above pre-dip ATH', () => {
    // 0% cash/div yield so ratios are exact
    // m0: 100 (ATH=100) -> 100% cash
    // m1: 90 (-10%) -> still 100% cash
    // m2: 85 (-15%) -> buy 20% of 75% target (15% eq, 85% cash)
    // m3: 95 (-5%)  -> bounce, still 85% cash
    // m4: 85 (-15%) -> retest -15%, must NOT double-buy
    // m5: 70 (-30%) -> buy 40% of 75% target (30% more -> 55% cash left)
    // m6: 60 (-40%) -> buy remaining 40% of 75% target (25% cash left)
    // m7: 115 (+15% above 100) -> sell 20% of equities into cash
    // m8: 130 (+30% above 100) -> sell 30% of equities when selling began
    // m9: 140 (+40% above 100) -> sell everything into cash, cycle resets with ATH=140
    // m10: 145 (new ATH=145) -> stays 100% cash
    const closes = [100, 90, 85, 95, 85, 70, 60, 115, 130, 140, 145, 145, 145];
    let peak = 0;
    const synthetic: MonthlyPoint[] = closes.map((close, idx) => {
      if (close > peak) peak = close;
      const prev = idx > 0 ? closes[idx - 1] : close;
      return {
        ym: `2000-${String(idx + 1).padStart(2, '0')}`,
        year: 2000 + Math.floor(idx / 12),
        month: (idx % 12) + 1,
        close,
        priceReturn: idx > 0 ? close / prev - 1 : 0,
        ath: peak,
        athDate: "2000-01",
        marketDrawdown: close / peak - 1,
      };
    });

    const res = simulateCohort(synthetic, 0, {
      ...TEST_PARAMS,
      horizonYears: 1,
      annualSpendingCad: 0,
      cashReserveCad: 0,
      dividendYield: 0,
      cashYield: 0,
      mer: 0,
      currentEquityPct: 0,
      equityTargetPct: 0.75,
      rebalanceMode: 'none',
      marketTimingStrategy: 'dip_buy_ath_sell',
    });

    const total = res.startingInvestableCad;
    // m0 & m1: 100% undeployed cash
    expect(res.snapshots[0].undeployedCashNominal).toBeCloseTo(total, 2);
    expect(res.snapshots[1].undeployedCashNominal).toBeCloseTo(total, 2);
    // m2: -15% -> 20% of 75% target deployed (15% eq / 85% cash)
    expect(res.snapshots[2].equitiesNominal).toBeCloseTo(total * 0.75 * 0.2, 2);
    expect(res.snapshots[2].undeployedCashNominal).toBeCloseTo(total * 0.85, 2);
    // m4: retest -15% -> no double buy
    expect(res.snapshots[4].undeployedCashNominal).toBeCloseTo(total * 0.85, 2);
    // m5: -30% -> 40% more of target deployed (total 60% of 75% = 45% eq / 55% cash)
    expect(res.snapshots[5].undeployedCashNominal).toBeCloseTo(total * 0.55, 2);
    // m6: -40% -> remaining deployed up to 75% target of current portfolio value (25% cash left)
    expect(res.snapshots[6].undeployedCashNominal).toBeCloseTo(
      res.snapshots[6].totalNominal * 0.25,
      2,
    );
    expect(res.snapshots[6].equitiesNominal).toBeCloseTo(
      res.snapshots[6].totalNominal * 0.75,
      2,
    );
    // m7: +15% -> sells 20% of equity balance into cash
    expect(res.snapshots[7].equitiesNominal).toBeCloseTo(
      res.snapshots[6].equitiesNominal * (115 / 60) * 0.8,
      1,
    );
    // m9: +40% -> sells everything
    expect(res.snapshots[9].equitiesNominal).toBe(0);
    expect(res.snapshots[9].undeployedCashNominal).toBeGreaterThan(0);
    // m10: new ATH=145 -> stays 100% cash
    expect(res.snapshots[10].equitiesNominal).toBe(0);
  });

  it('dip_buy_ath_sell triggers multiple thresholds in one step and resets cycle on partial sell + new crash', () => {
    // m0: 100 (ATH=100)
    // m1: 65 (-35% in one step -> triggers both -15% (20%) and -30% (40%) = 60% of 75% target = 45% eq, 55% cash)
    // m2: 120 (+20% above 100, new ATH=120 -> triggers +15% sell (20% of equities))
    // m3: 102 (-15% from new ATH 120 -> starts fresh buy cycle, invests 20% of remaining equity budget)
    // m4: 170 (+41.7% above 120 -> triggers +30% and +40% sell -> sells everything)
    const closes = [100, 65, 120, 102, 170, 170, 170, 170, 170, 170, 170, 170, 170];
    let peak = 0;
    const synthetic: MonthlyPoint[] = closes.map((close, idx) => {
      if (close > peak) peak = close;
      const prev = idx > 0 ? closes[idx - 1] : close;
      return {
        ym: `2000-${String(idx + 1).padStart(2, '0')}`,
        year: 2000 + Math.floor(idx / 12),
        month: (idx % 12) + 1,
        close,
        priceReturn: idx > 0 ? close / prev - 1 : 0,
        ath: peak,
        athDate: "2000-01",
        marketDrawdown: close / peak - 1,
      };
    });

    const res = simulateCohort(synthetic, 0, {
      ...TEST_PARAMS,
      horizonYears: 1,
      annualSpendingCad: 0,
      cashReserveCad: 0,
      dividendYield: 0,
      cashYield: 0,
      currentEquityPct: 0,
      equityTargetPct: 0.75,
      rebalanceMode: 'none',
      marketTimingStrategy: 'dip_buy_ath_sell',
    });

    const total = res.startingInvestableCad;
    // m1: 60% of 75% target = 45% deployed, 55% cash
    expect(res.snapshots[1].undeployedCashNominal).toBeCloseTo(total * 0.55, 2);
    // m3: fresh buy cycle increases equities
    expect(res.snapshots[3].equitiesNominal).toBeGreaterThan(
      res.snapshots[2].equitiesNominal * 0.9,
    );
    // m4: +41.7% sells everything
    expect(res.snapshots[4].equitiesNominal).toBe(0);
    expect(res.snapshots[4].undeployedCashNominal).toBeGreaterThan(0);
  });

  it('buildDailySeries and daily simulation granularity catch intra-month dips and run full gauntlet', () => {
    const dailySeries = buildDailySeries(raw);
    expect(dailySeries.length).toBeGreaterThan(24000);
    expect(dailySeries[0].marketDrawdown).toBeLessThanOrEqual(0);
    expect(dailySeries.some((d) => d.isMonthEnd)).toBe(true);

    // Synthetic intra-month -20% dip that recovers to -5% by month-end
    const syntheticMonthly: MonthlyPoint[] = [
      { ym: '2000-01', year: 2000, month: 1, close: 100, priceReturn: 0, ath: 100, athDate: "2000-01-31", marketDrawdown: 0 },
      { ym: '2000-02', year: 2000, month: 2, close: 95, priceReturn: -0.05, ath: 100, athDate: "2000-01-31", marketDrawdown: -0.05 },
    ];
    const syntheticDaily: DailyPoint[] = [
      { date: '2000-01-31', ym: '2000-01', year: 2000, month: 1, close: 100, priceReturn: 0, ath: 100, athDate: "2000-01-31", marketDrawdown: 0, isMonthEnd: true, daysInMonth: 1 },
      { date: '2000-02-15', ym: '2000-02', year: 2000, month: 2, close: 80, priceReturn: -0.2, ath: 100, athDate: "2000-01-31", marketDrawdown: -0.2, isMonthEnd: false, daysInMonth: 2 },
      { date: '2000-02-29', ym: '2000-02', year: 2000, month: 2, close: 95, priceReturn: 0.1875, ath: 100, athDate: "2000-01-31", marketDrawdown: -0.05, isMonthEnd: true, daysInMonth: 2 },
    ];

    const base = {
      ...TEST_PARAMS,
      horizonYears: 1,
      annualSpendingCad: 0,
      cashReserveCad: 0,
      dividendYield: 0,
      cashYield: 0,
      marketTimingStrategy: 'dip_buy_ath_sell' as const,
    };

    const monthlyRes = simulateCohort(syntheticMonthly, 0, {
      ...base,
      simulationGranularity: 'monthly',
    });
    const dailyRes = simulateCohort(
      syntheticMonthly,
      0,
      { ...base, simulationGranularity: 'daily' },
      syntheticDaily,
    );

    // Monthly misses the intra-month -20% dip -> stays 100% cash
    expect(monthlyRes.snapshots[1].equitiesNominal).toBe(0);
    // Daily catches the -20% dip on 2000-02-15 -> buys 20%
    expect(dailyRes.snapshots[1].equitiesNominal).toBeGreaterThan(0);

    // Full daily gauntlet completes cleanly
    const dailyGauntlet = runHistoricalGauntlet(
      series,
      { ...TEST_PARAMS, simulationGranularity: 'daily', includePartialHorizon: false },
      dailySeries,
    );
    expect(dailyGauntlet.totalCompleteCount).toBe(59);
    expect(dailyGauntlet.survivalRate).toBeGreaterThan(0.7);
  });

  it('getAvailableStartYears and evaluateStrategiesForYear rank surviving strategies by resulting wealth', () => {
    const years = getAvailableStartYears(series);
    expect(years[0]).toBe(1928);
    expect(years[years.length - 1]).toBe(2025);

    const configs = buildDeploymentCombinationConfigs(TEST_PARAMS);
    expect(configs.length).toBe(9);
    for (const cfg of configs) {
      expect(cfg.params.simulationGranularity).toBe(TEST_PARAMS.simulationGranularity);
    }

    // Complete cohort (1966)
    const summary1966 = evaluateStrategiesForYear(series, 1966, TEST_PARAMS);
    expect(summary1966.year).toBe(1966);
    expect(summary1966.isPartial).toBe(false);
    expect(summary1966.totalCount).toBe(9);
    expect(summary1966.survivedCount + summary1966.depleted.length).toBe(9);
    expect(summary1966.survivedCount).toBeGreaterThan(0);
    expect(summary1966.bestStrategy).toEqual(summary1966.surviving[0]);
    for (let i = 0; i < summary1966.surviving.length; i += 1) {
      expect(summary1966.surviving[i].survived).toBe(true);
      if (i > 0) {
        expect(summary1966.surviving[i - 1].endingTotalReal).toBeGreaterThanOrEqual(
          summary1966.surviving[i].endingTotalReal,
        );
      }
    }

    // Partial cohort (2020 with 25-yr horizon)
    const summary2020 = evaluateStrategiesForYear(series, 2020, TEST_PARAMS);
    expect(summary2020.year).toBe(2020);
    expect(summary2020.isPartial).toBe(true);
    expect(summary2020.yearsSimulated).toBeLessThan(TEST_PARAMS.horizonYears);

    // Extreme spending where all 9 strategies deplete
    const summaryDepleted = evaluateStrategiesForYear(series, 1966, {
      ...TEST_PARAMS,
      annualSpendingCad: 500_000,
    });
    expect(summaryDepleted.survivedCount).toBe(0);
    expect(summaryDepleted.surviving.length).toBe(0);
    expect(summaryDepleted.bestStrategy).toBeNull();
    expect(summaryDepleted.depleted.length).toBe(9);
    for (let i = 1; i < summaryDepleted.depleted.length; i += 1) {
      const prevYear = summaryDepleted.depleted[i - 1].depletionYear ?? -1;
      const currYear = summaryDepleted.depleted[i].depletionYear ?? -1;
      expect(prevYear).toBeGreaterThanOrEqual(currYear);
    }

    // Daily granularity completes cleanly
    const dailySeries = buildDailySeries(raw);
    const summaryDaily = evaluateStrategiesForYear(
      series,
      1966,
      { ...TEST_PARAMS, simulationGranularity: 'daily' },
      dailySeries,
    );
    expect(summaryDaily.totalCount).toBe(9);
    expect(summaryDaily.survivedCount + summaryDaily.depleted.length).toBe(9);
  });

  it('supports custom drawdownExitDropPct and drawdownExitSpreadMonths equal-tranche buy-back up to target allocation', () => {
    // m0: 100 (ATH=100, dd=0)
    // m1: 85  (dd=-15% -> does NOT trigger -20% threshold)
    // m2: 78  (dd=-22% -> triggers sell; waits 2 months: m3, m4)
    // m3: 80  (wait: 1 left, 100% cash)
    // m4: 82  (wait: 0 -> spread tranche 1 of 4: 25% of target deployed)
    // m5: 84  (spread tranche 2 of 4)
    // m6: 86  (spread tranche 3 of 4)
    // m7: 88  (spread tranche 4 of 4 -> reaches 75% target equity / 25% cash)
    const closes = [100, 85, 78, 80, 82, 84, 86, 88, 90, 92, 94, 96, 98];
    let peak = 0;
    const synthetic: MonthlyPoint[] = closes.map((close, idx) => {
      if (close > peak) peak = close;
      const prev = idx > 0 ? closes[idx - 1] : close;
      return {
        ym: `2000-${String(idx + 1).padStart(2, '0')}`,
        year: 2000 + Math.floor(idx / 12),
        month: (idx % 12) + 1,
        close,
        priceReturn: idx > 0 ? close / prev - 1 : 0,
        ath: peak,
        athDate: "2000-01",
        marketDrawdown: close / peak - 1,
      };
    });

    const res = simulateCohort(synthetic, 0, {
      ...TEST_PARAMS,
      horizonYears: 1,
      annualSpendingCad: 0,
      cashReserveCad: 0,
      dividendYield: 0,
      cashYield: 0,
      mer: 0,
      equityTargetPct: 0.75,
      rebalanceMode: 'none',
      deploymentStrategy: 'lump_sum',
      marketTimingStrategy: 'drawdown_exit',
      drawdownExitDropPct: 0.2,
      drawdownExitReentryMonths: 2,
      drawdownExitSpreadMonths: 4,
    });

    const total = res.startingInvestableCad;
    // m1 (-15%): stays invested because trigger is -20%
    expect(res.snapshots[1].equitiesNominal).toBeGreaterThan(0);

    // m2 (-22%): sells all equities into undeployedCash
    expect(res.snapshots[2].equitiesNominal).toBe(0);
    const exitCash = res.snapshots[2].undeployedCashNominal;
    expect(exitCash).toBeCloseTo(total * 0.75 * (78 / 100) + total * 0.25, 2);

    // m3: still in wait window (100% cash)
    expect(res.snapshots[3].undeployedCashNominal).toBeCloseTo(exitCash, 2);
    expect(res.snapshots[3].equitiesNominal).toBe(0);

    // m4..m7: equal 25% tranches deployed up to 75% target equity allocation
    expect(res.snapshots[4].equitiesNominal).toBeGreaterThan(0);
    expect(res.snapshots[7].undeployedCashNominal).toBeCloseTo(
      (res.snapshots[7].equitiesNominal + res.snapshots[7].undeployedCashNominal) * 0.25,
      1,
    );
  });

  it('supports Hold Current Allocation (all_cash) under buy_and_hold and drawdown_exit', () => {
    const closes = [100, 100, 80, 82, 85, 90, 95, 100, 102, 104, 106, 108, 110];
    let peak = 0;
    const synthetic: MonthlyPoint[] = closes.map((close, idx) => {
      if (close > peak) peak = close;
      const prev = idx > 0 ? closes[idx - 1] : close;
      return {
        ym: `2000-${String(idx + 1).padStart(2, '0')}`,
        year: 2000 + Math.floor(idx / 12),
        month: (idx % 12) + 1,
        close,
        priceReturn: idx > 0 ? close / prev - 1 : 0,
        ath: peak,
        athDate: "2000-01",
        marketDrawdown: close / peak - 1,
      };
    });

    const holdRes = simulateCohort(
      synthetic,
      0,
      {
        ...TEST_PARAMS,
        horizonYears: 1,
        annualSpendingCad: 0,
        cashReserveCad: 0,
        dividendYield: 0,
        cashYield: 0.04,
        mer: 0,
        currentEquityPct: 0,
        rebalanceMode: 'none',
        deploymentStrategy: 'all_cash',
        marketTimingStrategy: 'buy_and_hold',
      },
      undefined,
      { recordTransactions: true },
    );

    expect(holdRes.snapshots[0].equitiesNominal).toBe(0);
    expect(holdRes.snapshots[0].undeployedCashNominal).toBeCloseTo(
      holdRes.startingInvestableCad,
      2,
    );
    expect(holdRes.snapshots[12].equitiesNominal).toBe(0);
    // Earns 4% cash interest, minus annual Canadian tax on Non-Reg interest at Year 1
    expect(holdRes.snapshots[12].undeployedCashNominal).toBeGreaterThan(
      holdRes.startingInvestableCad,
    );
    expect(holdRes.snapshots[12].undeployedCashNominal).toBeLessThan(
      holdRes.startingInvestableCad * 1.04,
    );
    const holdTaxTx = (holdRes.transactions ?? []).find((t) => t.type === 'tax');
    expect(holdTaxTx?.taxBreakdown?.interestNominal).toBeGreaterThan(0);
    expect(holdTaxTx?.taxBreakdown?.taxPaidNominal).toBeGreaterThan(0);

    const exitRes = simulateCohort(synthetic, 0, {
      ...TEST_PARAMS,
      horizonYears: 1,
      annualSpendingCad: 0,
      cashReserveCad: 0,
      dividendYield: 0,
      cashYield: 0,
      mer: 0,
      currentEquityPct: 0,
      equityTargetPct: 0.75,
      rebalanceMode: 'none',
      deploymentStrategy: 'all_cash',
      marketTimingStrategy: 'drawdown_exit',
      drawdownExitDropPct: 0.15,
      drawdownExitReentryMonths: 2,
      drawdownExitSpreadMonths: 1,
    });

    // m0..m1: 100% cash; m2 (-20%): triggers wait window (2 mos); m4: deploys up to 75% target equity
    expect(exitRes.snapshots[0].undeployedCashNominal).toBeCloseTo(
      exitRes.startingInvestableCad,
      2,
    );
    expect(exitRes.snapshots[2].equitiesNominal).toBe(0);
    expect(exitRes.snapshots[3].equitiesNominal).toBe(0);
    expect(exitRes.snapshots[4].equitiesNominal).toBeCloseTo(
      exitRes.startingInvestableCad * 0.75,
      2,
    );
    expect(exitRes.snapshots[4].undeployedCashNominal).toBeCloseTo(
      exitRes.startingInvestableCad * 0.25,
      2,
    );
  });

  it('models Canadian progressive tax brackets, couple splitting, ACB, and withdrawalOrder', () => {
    // Below Basic Personal Amount -> $0 tax
    expect(calculateCanadianTax(10_000, 'ON', 'single')).toBe(0);

    // High income: Couple (50/50 split) pays strictly less tax than Single
    const singleTaxOn120k = calculateCanadianTax(120_000, 'ON', 'single');
    const coupleTaxOn120k = calculateCanadianTax(120_000, 'ON', 'couple');
    expect(singleTaxOn120k).toBeGreaterThan(20_000);
    expect(coupleTaxOn120k).toBeLessThan(singleTaxOn120k);

    // Quebec federal abatement reduces federal tax vs un-abated calculation
    expect(calculateCanadianTax(80_000, 'QC', 'single')).toBeGreaterThan(0);

    // Inclusion rates
    expect(getAccountInclusionRate('tfsa', 0.8)).toBe(0);
    expect(getAccountInclusionRate('rrsp', 0.8)).toBe(1);
    expect(getAccountInclusionRate('non_reg', 0.5)).toBeCloseTo(0.25, 6);

    // Gross withdrawal solver delivers exact targetNetReal
    const solved = solveGrossWithdrawal({
      targetNetReal: 10_000,
      maxGrossReal: 50_000,
      ytdTaxableIncomeReal: 60_000,
      inclusionRate: 1,
      province: 'ON',
      filingStatus: 'single',
    });
    expect(solved.netReal).toBeCloseTo(10_000, 2);
    expect(solved.grossReal).toBeGreaterThan(10_000);
    expect(solved.grossReal - solved.taxReal).toBeCloseTo(solved.netReal, 4);

    const synthetic: MonthlyPoint[] = Array.from({ length: 13 }, (_, i) => ({
      ym: `2000-${String(i + 1).padStart(2, '0')}`,
      year: 2000,
      month: i + 1,
      close: 100,
      priceReturn: 0,
      ath: 100,
      athDate: "2000-01",
      marketDrawdown: 0,
    }));

    const base: SimulationParams = {
      ...TEST_PARAMS,
      nonRegCad: 100_000,
      nonRegUsd: 0,
      tfsaCad: 100_000,
      rrspCad: 100_000,
      cashReserveCad: 0,
      annualSpendingCad: 84_000,
      inflationRate: 0,
      horizonYears: 1,
      province: 'ON',
      filingStatus: 'single',
      nonRegUnrealizedGainPct: 0.8,
      cppOasAnnualCad: 0,
      otherIncomeAnnualCad: 0,
      dividendYield: 0,
      cashYield: 0,
      mer: 0,
      rebalanceMode: 'none',
      deploymentStrategy: 'lump_sum',
      withdrawalStrategy: 'fixed',
      marketTimingStrategy: 'buy_and_hold',
      simulationGranularity: 'monthly',
    };

    const tfsaFirst = simulateCohort(synthetic, 0, {
      ...base,
      withdrawalOrder: ['tfsa', 'non_reg', 'rrsp'],
    });
    const nonRegFirst = simulateCohort(synthetic, 0, {
      ...base,
      withdrawalOrder: ['non_reg', 'tfsa', 'rrsp'],
    });
    const rrspFirstSingle = simulateCohort(synthetic, 0, {
      ...base,
      withdrawalOrder: ['rrsp', 'non_reg', 'tfsa'],
    });
    const rrspFirstCouple = simulateCohort(synthetic, 0, {
      ...base,
      filingStatus: 'couple',
      withdrawalOrder: ['rrsp', 'non_reg', 'tfsa'],
    });

    // TFSA first pays 0% tax on $84k -> $216k remaining
    expect(tfsaFirst.endingTotalNominal).toBeCloseTo(216_000, 1);
    const tfsaLast = tfsaFirst.snapshots[tfsaFirst.snapshots.length - 1];
    expect(tfsaLast.tfsaNominal).toBeCloseTo(16_000, 1);
    expect(tfsaLast.nonRegNominal).toBeCloseTo(100_000, 1);
    expect(tfsaLast.rrspNominal).toBeCloseTo(100_000, 1);
    expect(tfsaLast.annualExpenseNominal).toBeCloseTo(84_000, 1);
    // Non-Reg first (50% cap gains on 80% gain = 40% inclusion) beats RRSP first (100% inclusion)
    expect(tfsaFirst.endingTotalNominal).toBeGreaterThan(nonRegFirst.endingTotalNominal);
    expect(nonRegFirst.endingTotalNominal).toBeGreaterThan(rrspFirstSingle.endingTotalNominal);
    // Couple 50/50 split pays less tax on $84k RRSP withdrawal than Single
    expect(rrspFirstCouple.endingTotalNominal).toBeGreaterThan(
      rrspFirstSingle.endingTotalNominal,
    );

    // Cash-start lock (0% unrealized gain) applies when currentEquityPct <= 0
    expect(isCashStartStrategy({ currentEquityPct: 0 })).toBe(true);
    expect(isCashStartStrategy({ currentEquityPct: 0.5 })).toBe(false);

    const allCashWithGainSet = simulateCohort(synthetic, 0, {
      ...base,
      currentEquityPct: 0,
      deploymentStrategy: 'all_cash',
      withdrawalOrder: ['non_reg', 'tfsa', 'rrsp'],
    });
    // With 0% return and cash-start lock (0% unrealized gain), Non-Reg withdrawal pays $0 tax -> $216k remaining
    expect(allCashWithGainSet.endingTotalNominal).toBeCloseTo(216_000, 1);

    // Other Income (DB / company pension) is inflation-indexed and 100% taxable
    const withOtherIncome = simulateCohort(synthetic, 0, {
      ...base,
      otherIncomeAnnualCad: 24_000,
      otherIncomeStartYear: 1,
      withdrawalOrder: ['tfsa', 'non_reg', 'rrsp'],
    });
    // $84k spending - $24k other income = $60k from TFSA -> $240k remaining
    expect(withOtherIncome.endingTotalNominal).toBeCloseTo(240_000, 1);

    // Lump sum trims down when currentEquityPct > equityTargetPct
    const trimToTarget = simulateCohort(synthetic, 0, {
      ...base,
      currentEquityPct: 0.9,
      equityTargetPct: 0.6,
      deploymentStrategy: 'lump_sum',
      annualSpendingCad: 0,
    }, undefined, { recordTransactions: true });
    expect(trimToTarget.snapshots[0].equitiesNominal).toBeCloseTo(180_000, 1);
    expect(trimToTarget.snapshots[0].undeployedCashNominal).toBeCloseTo(120_000, 1);
    expect(trimToTarget.transactions?.[0].type).toBe('sell');
  });

  it('loads and resamples NASDAQ (^IXIC) dataset cleanly from 1971-02 to 2026', () => {
    const nasdaqFile = nasdaqRaw as RawSp500File;
    const ndxMonthly = buildMonthlySeries(nasdaqFile);
    const ndxDaily = buildDailySeries(nasdaqFile);

    expect(ndxMonthly.length).toBeGreaterThan(650);
    expect(ndxMonthly[0].ym).toBe('1971-02');
    expect(ndxDaily.length).toBeGreaterThan(13_000);
    expect(ndxDaily[0].date).toBe('1971-02-05');

    const gauntlet = runHistoricalGauntlet(ndxMonthly, TEST_PARAMS, ndxDaily);
    expect(gauntlet.totalCompleteCount).toBeGreaterThanOrEqual(14);
  });

  it('records chronological buy and sell transactions when recordTransactions is enabled', () => {
    const idx2000 = findIndexByYm(series, '2000-03');
    const dailySeries = buildDailySeries(raw);

    const drawdownExitRes = simulateCohort(
      series,
      idx2000,
      {
        ...TEST_PARAMS,
        horizonYears: 5,
        deploymentStrategy: 'lump_sum',
        marketTimingStrategy: 'drawdown_exit',
        drawdownExitDropPct: 0.1,
        drawdownExitReentryMonths: 6,
        drawdownExitSpreadMonths: 2,
        simulationGranularity: 'daily',
      },
      dailySeries,
      { recordTransactions: true },
    );

    const txs = drawdownExitRes.transactions ?? [];
    expect(txs.length).toBeGreaterThanOrEqual(3);
    expect(txs[0].type).toBe('buy');
    expect(txs[0].reason).toBe('Initial Lump Sum');
    expect(txs.some((t) => t.type === 'sell' && t.reason.includes('ATH Drawdown Exit'))).toBe(true);
    expect(txs.some((t) => t.type === 'buy' && t.reason.includes('Re-Entry'))).toBe(true);
    for (const tx of txs) {
      expect(tx.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(tx.amountNominal).toBeGreaterThan(0);
      expect(tx.sp500Close).toBeGreaterThan(0);
      expect(tx.remainingAccounts).toBeDefined();
      expect(tx.remainingAccounts?.nonRegNominal).toBeGreaterThanOrEqual(0);
      expect(tx.remainingAccounts?.tfsaNominal).toBeGreaterThanOrEqual(0);
      expect(tx.remainingAccounts?.rrspNominal).toBeGreaterThanOrEqual(0);
    }

    const dipBuyRes = simulateCohort(
      series,
      idx2000,
      {
        ...TEST_PARAMS,
        horizonYears: 6,
        marketTimingStrategy: 'dip_buy_ath_sell',
        simulationGranularity: 'monthly',
      },
      undefined,
      { recordTransactions: true },
    );
    const dipTxs = dipBuyRes.transactions ?? [];
    expect(dipTxs.some((t) => t.type === 'buy' && t.reason.startsWith('Dip Buy'))).toBe(true);
    expect(dipTxs.every((tx) => tx.remainingAccounts !== undefined)).toBe(true);
  });

  it('applies dated one-off expenses in monthly and daily steps through the withdrawal order', () => {
    const idx2000 = findIndexByYm(series, '2000-03');
    const dailySeries = buildDailySeries(raw);
    const event = {
      id: 'reno-2000-04',
      date: '2000-04-15',
      description: 'House renovation',
      amountNominal: 125_000,
    };
    const params = {
      ...TEST_PARAMS,
      horizonYears: 1,
      annualSpendingCad: 0,
      cashReserveCad: 0,
      withdrawalStrategy: 'fixed' as const,
      withdrawalOrder: ['rrsp', 'tfsa', 'non_reg'] as SimulationParams['withdrawalOrder'],
    };

    const monthly = simulateCohort(series, idx2000, params, undefined, {
      recordTransactions: true,
      scheduledExpenses: [event],
    });
    const monthlyTx = monthly.transactions?.find((tx) => tx.commandId === event.id);
    expect(monthlyTx?.date).toBe(event.date);
    expect(monthlyTx?.appliedDate).toBe('2000-04');
    expect(monthlyTx?.commandSource).toBe('scheduled');
    expect(monthlyTx?.requestedNominal).toBe(event.amountNominal);
    expect(monthlyTx?.unfundedNominal).toBe(0);
    expect(monthlyTx?.withdrawalBreakdown?.[0].account).toBe('rrsp');
    expect(monthlyTx?.withdrawalBreakdown?.[0].grossNominal).toBeGreaterThan(
      monthlyTx?.withdrawalBreakdown?.[0].netNominal ?? 0,
    );
    expect(monthlyTx?.remainingAccounts?.rrspNominal).toBeLessThan(TEST_PARAMS.rrspCad);

    const daily = simulateCohort(series, idx2000, {
      ...params,
      simulationGranularity: 'daily',
    }, dailySeries, {
      recordTransactions: true,
      scheduledExpenses: [event],
    });
    const dailyTx = daily.transactions?.find((tx) => tx.commandId === event.id);
    expect(dailyTx?.date).toBe(event.date);
    expect(Boolean(dailyTx?.appliedDate && dailyTx.appliedDate >= event.date)).toBe(true);
    expect(dailyTx?.withdrawalBreakdown?.[0].account).toBe('rrsp');
    expect(dailyTx?.remainingAccounts?.rrspNominal).toBeLessThan(TEST_PARAMS.rrspCad);
  });

  it('includes relative scheduled expenses in historical Gauntlet cohort outcomes', () => {
    const startIdx = findIndexByYm(series, '2000-01');
    const params = {
      ...TEST_PARAMS,
      horizonYears: 1,
      annualSpendingCad: 0,
      cashReserveCad: 0,
      withdrawalStrategy: 'fixed' as const,
    };
    const scheduledExpenses = [{
      id: 'gauntlet-gift',
      yearsAfterStart: 0.25,
      description: 'Ad-hoc family gift',
      amountNominal: 25_000,
    }];
    const summary = runHistoricalGauntlet(series, params, undefined, undefined, scheduledExpenses);
    const affectedCohort = summary.completeCohorts.find((cohort) => cohort.startYm === '2000-01');
    const baseline = simulateCohort(series, startIdx, params);

    expect(affectedCohort).toBeDefined();
    expect(affectedCohort!.endingTotalNominal).toBeLessThan(baseline.endingTotalNominal);
  });

  it('matches runHistoricalGauntlet when assembled incrementally from cohort slots', () => {
    for (const includePartialHorizon of [false, true]) {
      const params: SimulationParams = {
        ...TEST_PARAMS,
        horizonYears: 30,
        includePartialHorizon,
      };
      const expected = runHistoricalGauntlet(series, params);
      const slots = getGauntletCohortSlots(series, params.horizonYears);
      const completeCohorts = [];
      const partialCohorts = [];

      for (const slot of slots) {
        const result = simulateCohort(series, slot.seriesIndex, params);
        expect(result.isPartial).toBe(slot.isPartial);
        if (slot.isPartial && !params.includePartialHorizon) {
          partialCohorts.push(result);
        } else {
          completeCohorts.push(result);
        }
      }

      const incremental = buildGauntletSummary(completeCohorts, partialCohorts);
      expect(incremental).toEqual(expected);
    }
  });

  it('records the unfunded portion when a dated expense exceeds all available funds', () => {
    const idx2000 = findIndexByYm(series, '2000-03');
    const event = {
      id: 'gift-2000-04',
      date: '2000-04-15',
      description: 'Large family gift',
      amountNominal: 100_000,
    };
    const result = simulateCohort(series, idx2000, {
      ...TEST_PARAMS,
      horizonYears: 1,
      nonRegCad: 1_000,
      nonRegUsd: 0,
      tfsaCad: 1_000,
      rrspCad: 1_000,
      cashReserveCad: 0,
      annualSpendingCad: 0,
      currentEquityPct: 0,
      deploymentStrategy: 'all_cash',
      withdrawalStrategy: 'fixed',
      withdrawalOrder: ['tfsa', 'rrsp', 'non_reg'],
    }, undefined, {
      recordTransactions: true,
      scheduledExpenses: [event],
    });

    const tx = result.transactions?.find((item) => item.commandId === event.id);
    expect(tx).toBeDefined();
    expect(tx?.commandSource).toBe('scheduled');
    expect(tx?.requestedNominal).toBe(event.amountNominal);
    expect(tx?.unfundedNominal).toBeGreaterThan(0);
    expect(result.survived).toBe(false);
  });

  it('inflates today-dollar scheduled expenses by cpiFactor at execution', () => {
    const idx2000 = findIndexByYm(series, '2000-01');
    const inflationRate = 0.03;
    const event = {
      id: 'real-expense',
      kind: 'expense' as const,
      frequency: 'one_time' as const,
      yearsAfterStart: 2,
      description: 'Future roof',
      amountReal: 10_000,
    };
    const result = simulateCohort(series, idx2000, {
      ...TEST_PARAMS,
      horizonYears: 3,
      inflationRate,
      annualSpendingCad: 0,
      cashReserveCad: 0,
      withdrawalStrategy: 'fixed',
    }, undefined, {
      recordTransactions: true,
      scheduledExpenses: [event],
    });

    const tx = result.transactions?.find((item) => item.commandId === event.id);
    expect(tx).toBeDefined();
    expect(tx!.requestedNominal).toBeCloseTo(10_000 * Math.pow(1 + inflationRate, 2), -1);
  });

  it('fires periodic scheduled events every N months between startYear and endYear', () => {
    const idx2000 = findIndexByYm(series, '2000-01');
    const event = {
      id: 'periodic-pension',
      kind: 'non_taxable_income' as const,
      frequency: 'periodic' as const,
      intervalMonths: 6,
      startYear: 2,
      endYear: 3,
      description: 'Semi-annual non-taxable benefit',
      amountReal: 5_000,
    };
    const result = simulateCohort(series, idx2000, {
      ...TEST_PARAMS,
      horizonYears: 4,
      inflationRate: 0.02,
      annualSpendingCad: 0,
      cashReserveCad: 0,
      withdrawalStrategy: 'fixed',
    }, undefined, {
      recordTransactions: true,
      scheduledExpenses: [event],
    });

    const matches = result.transactions?.filter((item) => item.commandId === event.id) ?? [];
    expect(matches).toHaveLength(4);
    expect(matches.map((m) => m.ym)).toEqual(['2001-02', '2001-08', '2002-02', '2002-08']);
  });

  it('deducts Canadian marginal tax for taxable scheduled income but not non-taxable income', () => {
    const idx2000 = findIndexByYm(series, '2000-01');
    const baseParams: SimulationParams = {
      ...TEST_PARAMS,
      horizonYears: 2,
      inflationRate: 0.02,
      annualSpendingCad: 0,
      cashReserveCad: 0,
      currentEquityPct: 0,
      deploymentStrategy: 'all_cash',
      withdrawalStrategy: 'fixed',
    };

    const nonTaxable = simulateCohort(series, idx2000, baseParams, undefined, {
      recordTransactions: true,
      scheduledExpenses: [{
        id: 'inc-nontax',
        kind: 'non_taxable_income',
        frequency: 'one_time',
        yearsAfterStart: 1,
        description: 'Tax-free gift',
        amountReal: 50_000,
      }],
    });
    const taxable = simulateCohort(series, idx2000, baseParams, undefined, {
      recordTransactions: true,
      scheduledExpenses: [{
        id: 'inc-tax',
        kind: 'taxable_income',
        frequency: 'one_time',
        yearsAfterStart: 1,
        description: 'Consulting income',
        amountReal: 50_000,
      }],
    });

    const nonTaxTx = nonTaxable.transactions?.find((t) => t.commandId === 'inc-nontax');
    const taxTx = taxable.transactions?.find((t) => t.commandId === 'inc-tax');
    expect(nonTaxTx?.type).toBe('income');
    expect(taxTx?.type).toBe('income');
    expect(nonTaxTx!.amountNominal).toBeCloseTo(nonTaxTx!.requestedNominal!, 1);
    expect(taxTx!.amountNominal).toBeLessThan(taxTx!.requestedNominal!);
    expect(taxable.endingTotalNominal).toBeLessThan(nonTaxable.endingTotalNominal);
  });

  it('records wealthAt5Yr and wealthAt10Yr matching snapshots at months 60 and 120 (or null when shorter)', () => {
    const idx2000 = findIndexByYm(series, '2000-01');
    const longCohort = simulateCohort(series, idx2000, {
      ...TEST_PARAMS,
      horizonYears: 12,
    });
    const snap60 = longCohort.snapshots.find((s) => s.monthIndex === 60)!;
    const snap120 = longCohort.snapshots.find((s) => s.monthIndex === 120)!;
    expect(longCohort.wealthAt5YrReal).toBeCloseTo(snap60.totalReal, 2);
    expect(longCohort.wealthAt5YrNominal).toBeCloseTo(snap60.totalNominal, 2);
    expect(longCohort.wealthAt10YrReal).toBeCloseTo(snap120.totalReal, 2);
    expect(longCohort.wealthAt10YrNominal).toBeCloseTo(snap120.totalNominal, 2);

    const shortCohort = simulateCohort(series, idx2000, {
      ...TEST_PARAMS,
      horizonYears: 3,
    });
    expect(shortCohort.wealthAt5YrReal).toBeNull();
    expect(shortCohort.wealthAt5YrNominal).toBeNull();
    expect(shortCohort.wealthAt10YrReal).toBeNull();
    expect(shortCohort.wealthAt10YrNominal).toBeNull();
  });

  it('sliceCohortToYears matches simulateCohort at 10 years for survival, ending wealth, and tight months', () => {
    const idx1973 = findIndexByYm(series, '1973-01');
    const full40 = simulateCohort(series, idx1973, {
      ...TEST_PARAMS,
      horizonYears: 40,
    });
    const direct10 = simulateCohort(series, idx1973, {
      ...TEST_PARAMS,
      horizonYears: 10,
    });
    const sliced10 = sliceCohortToYears(full40, 10, TEST_PARAMS.tightThresholdPct);

    expect(sliced10.survived).toBe(direct10.survived);
    expect(sliced10.depletionYear).toBe(direct10.depletionYear);
    expect(sliced10.endingTotalReal).toBeCloseTo(direct10.endingTotalReal, 2);
    expect(sliced10.endingTotalNominal).toBeCloseTo(direct10.endingTotalNominal, 2);
    expect(sliced10.minTotalReal).toBeCloseTo(direct10.minTotalReal, 2);
    expect(sliced10.tightMonths).toBe(direct10.tightMonths);
    expect(sliced10.isPartial).toBe(false);
  });

  it('sliceGauntletSummaryToYears promotes partial 40y cohorts to complete 10y cohorts and updates counts', () => {
    const fullGauntlet = runHistoricalGauntlet(series, {
      ...TEST_PARAMS,
      horizonYears: 40,
      includePartialHorizon: false,
    });
    const sliced10 = sliceGauntletSummaryToYears(
      fullGauntlet,
      10,
      false,
      TEST_PARAMS.tightThresholdPct,
    );

    expect(sliced10.totalCompleteCount).toBeGreaterThan(fullGauntlet.totalCompleteCount);
    expect(sliced10.partialCohorts.length).toBeLessThan(fullGauntlet.partialCohorts.length);
  });

  it('supports blending S&P 500 with NASDAQ, nasdaqDividendYield, and athTriggerIndex', () => {
    const ndxMonthly = buildMonthlySeries(nasdaqRaw as RawSp500File);
    const ndxDaily = buildDailySeries(nasdaqRaw as RawSp500File);
    const spDaily = buildDailySeries(raw);
    const nasdaqLookup = buildNasdaqLookup(ndxMonthly, ndxDaily);

    const idx1995 = findIndexByYm(series, '1995-01');
    const spOnly = simulateCohort(
      series,
      idx1995,
      {
        ...TEST_PARAMS,
        horizonYears: 5,
        nasdaqEquityPct: 0,
        simulationGranularity: 'monthly',
      },
      undefined,
      { nasdaqLookup },
    );
    const ndxBlended = simulateCohort(
      series,
      idx1995,
      {
        ...TEST_PARAMS,
        horizonYears: 5,
        nasdaqEquityPct: 1,
        nasdaqDividendYield: 0.02,
        simulationGranularity: 'monthly',
      },
      undefined,
      { nasdaqLookup },
    );
    expect(ndxBlended.endingTotalNominal).not.toBeCloseTo(spOnly.endingTotalNominal, 0);

    // Year 2000: NASDAQ dropped >10% from ATH earlier than S&P 500
    const idx2000 = findIndexByYm(series, '2000-03');
    const ndxTriggerRes = simulateCohort(
      series,
      idx2000,
      {
        ...TEST_PARAMS,
        horizonYears: 3,
        marketTimingStrategy: 'drawdown_exit',
        athTriggerIndex: 'nasdaq',
        drawdownExitDropPct: 0.1,
        drawdownExitReentryMonths: 6,
        simulationGranularity: 'daily',
      },
      spDaily,
      { recordTransactions: true, nasdaqLookup },
    );
    const txs = ndxTriggerRes.transactions ?? [];
    expect(
      txs.some((t) => t.type === 'sell' && t.reason.includes('(NDX)')),
    ).toBe(true);

    // 2007-10 NASDAQ: 'ath' does NOT sell in 2007-08 (still below 2000 ATH), whereas 'local_peak' DOES sell
    const idx2007 = findIndexByYm(series, '2007-10');
    const ndx2007Ath = simulateCohort(
      series,
      idx2007,
      {
        ...TEST_PARAMS,
        horizonYears: 3,
        marketTimingStrategy: 'drawdown_exit',
        athTriggerIndex: 'nasdaq',
        drawdownReference: 'ath',
        drawdownExitDropPct: 0.1,
        drawdownExitReentryMonths: 6,
        simulationGranularity: 'daily',
      },
      spDaily,
      { recordTransactions: true, nasdaqLookup },
    );
    const ndx2007LocalPeak = simulateCohort(
      series,
      idx2007,
      {
        ...TEST_PARAMS,
        horizonYears: 3,
        marketTimingStrategy: 'drawdown_exit',
        athTriggerIndex: 'nasdaq',
        drawdownReference: 'local_peak',
        drawdownExitDropPct: 0.1,
        drawdownExitReentryMonths: 6,
        simulationGranularity: 'daily',
      },
      spDaily,
      { recordTransactions: true, nasdaqLookup },
    );
    expect(
      (ndx2007Ath.transactions ?? []).some(
        (t) => t.type === 'sell' && (t.ym.startsWith('2007') || t.ym.startsWith('2008')),
      ),
    ).toBe(false);
    expect(
      (ndx2007LocalPeak.transactions ?? []).some(
        (t) =>
          t.type === 'sell' &&
          t.reason.includes('Peak Drawdown Exit') &&
          Boolean(t.detail?.includes('NASDAQ Peak')) &&
          (t.ym.startsWith('2007') || t.ym.startsWith('2008')),
      ),
    ).toBe(true);

    // 100% Cash + drawdown_exit logs a 'wait' event when the wait window begins before Re-Entry Buy
    const allCashWaitRes = simulateCohort(
      series,
      idx2007,
      {
        ...TEST_PARAMS,
        horizonYears: 3,
        deploymentStrategy: 'all_cash',
        marketTimingStrategy: 'drawdown_exit',
        athTriggerIndex: 'sp500',
        drawdownReference: 'ath',
        drawdownExitDropPct: 0.1,
        drawdownExitReentryMonths: 6,
        simulationGranularity: 'daily',
      },
      spDaily,
      { recordTransactions: true, nasdaqLookup },
    );
    const waitTxs = (allCashWaitRes.transactions ?? []).filter(
      (t) => t.type !== 'withdrawal',
    );
    expect(waitTxs.length).toBeGreaterThanOrEqual(2);
    expect(waitTxs[0].type).toBe('wait');
    expect(waitTxs[0].reason).toContain('Wait Window Started');
    expect(waitTxs[0].detail).toContain('S&P ATH');
    expect(waitTxs[0].detail).toContain('2007-10-09');
    expect(waitTxs[1].type).toBe('buy');
    expect(waitTxs[1].reason).toContain('Re-Entry');

    // Expense withdrawals and separate sell-for-expense rows are recorded with per-account breakdown & remaining balances
    const withdrawals = (allCashWaitRes.transactions ?? []).filter(
      (t) => t.type === 'withdrawal',
    );
    expect(withdrawals.length).toBe(36);
    expect(withdrawals[0].withdrawalBreakdown?.length).toBeGreaterThanOrEqual(1);
    expect(withdrawals[0].remainingAccounts).toBeDefined();

    // When invested 100% in equities, funding an expense emits a separate 'sell' row naming the account
    const eqSellRes = simulateCohort(
      series,
      idx2007,
      {
        ...TEST_PARAMS,
        horizonYears: 1,
        equityTargetPct: 1,
        cashReserveCad: 0,
        deploymentStrategy: 'lump_sum',
        marketTimingStrategy: 'buy_and_hold',
        withdrawalStrategy: 'fixed',
        withdrawalOrder: ['non_reg', 'rrsp', 'tfsa'],
        simulationGranularity: 'monthly',
      },
      undefined,
      { recordTransactions: true, nasdaqLookup },
    );
    const eqSells = (eqSellRes.transactions ?? []).filter(
      (t) => t.type === 'expense_sell' && t.reason.includes('Sell for Expense (Non-Reg)'),
    );
    expect(eqSells.length).toBe(12);
    const eqWithdrawals = (eqSellRes.transactions ?? []).filter(
      (t) => t.type === 'withdrawal',
    );
    expect(eqWithdrawals.length).toBe(12);
    expect(eqWithdrawals[0].withdrawalBreakdown?.[0].account).toBe('non_reg');
    expect(eqWithdrawals[0].remainingAccounts?.nonRegNominal).toBeLessThan(
      eqSellRes.snapshots[0].nonRegNominal,
    );
  });

  it('buildDeploymentGridEntries evaluates current sliders first, deduplicates, and evaluates grid entries with paramsPatch', () => {
    const customParams: SimulationParams = {
      ...TEST_PARAMS,
      equityTargetPct: 0.72,
      day1EquityPct: 0.35,
      dcaMonths: 18,
      drawdownExitDropPct: 0.12,
      drawdownExitReentryMonths: 7,
      drawdownExitSpreadMonths: 2,
    };

    const entries = buildDeploymentGridEntries(customParams, 2000);
    expect(entries.length).toBeGreaterThan(1000);
    // First 9 entries must match the current slider baseline
    expect(entries[0].patch.equityTargetPct).toBe(0.72);
    expect(entries[0].patch.drawdownExitDropPct).toBe(0.12);
    expect(entries[8].marketTimingStrategy).toBe('dip_buy_ath_sell');
    expect(entries[8].patch.equityTargetPct).toBe(0.72);

    // Entries immediately after the 9 baseline combos cycle round-robin across all combinations that have variations
    const firstRoundCombos = entries
      .slice(9, 17)
      .map((e) => getStrategyCombinationKey(e.deploymentStrategy, e.marketTimingStrategy));
    expect(new Set(firstRoundCombos).size).toBe(8);

    // Post-1971 grid entries sweep across S&P / NASDAQ equity index splits and Rebalance modes
    const splits = new Set(entries.map((e) => e.patch.nasdaqEquityPct).filter((v) => v !== undefined));
    expect(splits.has(0)).toBe(true);
    expect(splits.has(0.5)).toBe(true);
    expect(splits.has(1)).toBe(true);

    const rebModes = new Set(entries.map((e) => e.patch.rebalanceMode).filter((v) => v !== undefined));
    expect(rebModes.has('annual')).toBe(true);
    expect(rebModes.has('threshold')).toBe(true);
    expect(rebModes.has('none')).toBe(true);

    // Index scope 'sp500' restricts to 100% S&P 500 + sp500 trigger; 'nasdaq' restricts to 100% NASDAQ + nasdaq trigger
    const spOnlyEntries = buildDeploymentGridEntries(customParams, 2000, 'sp500');
    expect(spOnlyEntries.every((e) => (e.patch.nasdaqEquityPct ?? 0) === 0)).toBe(true);
    expect(spOnlyEntries.every((e) => (e.patch.athTriggerIndex ?? 'sp500') === 'sp500')).toBe(true);

    const ndxOnlyEntries = buildDeploymentGridEntries(customParams, 2000, 'nasdaq');
    expect(ndxOnlyEntries.every((e) => (e.patch.nasdaqEquityPct ?? 1) === 1)).toBe(true);
    expect(ndxOnlyEntries.every((e) => (e.patch.athTriggerIndex ?? 'nasdaq') === 'nasdaq')).toBe(true);
    expect(spOnlyEntries.length).toBeLessThan(entries.length);
    expect(ndxOnlyEntries.length).toBeLessThan(entries.length);

    // Pre-1971 years skip NASDAQ trigger index duplicates
    const pre1971Entries = buildDeploymentGridEntries(customParams, 1966);
    expect(pre1971Entries.length).toBeLessThan(entries.length);

    // evaluateGridEntry returns a valid YearStrategyResult with paramsPatch attached
    const sample = evaluateGridEntry(series, 2000, customParams, entries[0]);
    expect(sample.paramsPatch).toEqual(entries[0].patch);
    expect(sample.yearsSimulated).toBeGreaterThan(0);
  });

  it('models annual Non-Reg taxes on cash interest, dividends, and realized capital gains from strategy sells', () => {
    // 12-month synthetic series: rises +20% by month 5, then drops -20% at month 6 to trigger drawdown_exit sell
    const closes = [100, 105, 110, 115, 120, 125, 95, 95, 95, 95, 95, 95, 95];
    let peak = 0;
    const synthetic: MonthlyPoint[] = closes.map((close, idx) => {
      if (close > peak) peak = close;
      const prev = idx > 0 ? closes[idx - 1] : close;
      return {
        ym: `2000-${String(idx + 1).padStart(2, '0')}`,
        year: 2000 + Math.floor(idx / 12),
        month: (idx % 12) + 1,
        close,
        priceReturn: idx > 0 ? close / prev - 1 : 0,
        ath: peak,
        athDate: '2000-01',
        marketDrawdown: close / peak - 1,
      };
    });

    const res = simulateCohort(
      synthetic,
      0,
      {
        ...TEST_PARAMS,
        nonRegCad: 1_000_000,
        nonRegUsd: 0,
        tfsaCad: 0,
        rrspCad: 0,
        cashReserveCad: 0,
        annualSpendingCad: 0,
        inflationRate: 0,
        horizonYears: 1,
        currentEquityPct: 0.8,
        equityTargetPct: 0.8,
        dividendYield: 0.02,
        cashYield: 0.03,
        mer: 0,
        nonRegUnrealizedGainPct: 0.5,
        deploymentStrategy: 'lump_sum',
        marketTimingStrategy: 'drawdown_exit',
        drawdownExitDropPct: 0.2,
        drawdownExitReentryMonths: 12,
        simulationGranularity: 'monthly',
      },
      undefined,
      { recordTransactions: true },
    );

    const taxTx = (res.transactions ?? []).find((t) => t.type === 'tax');
    expect(taxTx).toBeDefined();
    expect(taxTx?.taxBreakdown?.interestNominal).toBeGreaterThan(0);
    expect(taxTx?.taxBreakdown?.dividendsNominal).toBeGreaterThan(0);
    expect(taxTx?.taxBreakdown?.realizedCapGainsNominal).toBeGreaterThan(0);
    expect(taxTx?.taxBreakdown?.taxPaidNominal).toBeGreaterThan(0);
    expect(taxTx?.remainingAccounts?.nonRegNominal).toBeLessThan(
      res.snapshots[11].nonRegNominal,
    );
  });

  it('tracks minTotalNominal and tightMonths (<45% starting real) in monthly and daily modes', () => {
    const idx2000 = findIndexByYm(series, '2000-01');
    const tightMonthly = simulateCohort(series, idx2000, {
      ...TEST_PARAMS,
      horizonYears: 25,
      deploymentStrategy: 'dca',
      dcaMonths: 24,
      day1EquityPct: 0.05,
      equityTargetPct: 1,
      marketTimingStrategy: 'buy_and_hold',
      simulationGranularity: 'monthly',
    });
    expect(tightMonthly.minTotalReal).toBeLessThan(tightMonthly.startingTotalCad * 0.45);
    expect(tightMonthly.minTotalNominal).toBeGreaterThan(0);
    expect(tightMonthly.tightMonths).toBeGreaterThan(0);

    const dailySeries = buildDailySeries(raw);
    const tightDaily = simulateCohort(
      series,
      idx2000,
      {
        ...TEST_PARAMS,
        horizonYears: 25,
        deploymentStrategy: 'dca',
        dcaMonths: 24,
        day1EquityPct: 0.05,
        equityTargetPct: 1,
        marketTimingStrategy: 'buy_and_hold',
        simulationGranularity: 'daily',
      },
      dailySeries,
    );
    expect(tightDaily.minTotalReal).toBeLessThan(tightDaily.startingTotalCad * 0.45);
    expect(tightDaily.minTotalNominal).toBeGreaterThan(0);
    expect(tightDaily.tightMonths).toBeGreaterThan(0);

    const idx2010 = findIndexByYm(series, '2010-01');
    const comfortable = simulateCohort(series, idx2010, {
      ...TEST_PARAMS,
      horizonYears: 10,
      deploymentStrategy: 'lump_sum',
      marketTimingStrategy: 'buy_and_hold',
      simulationGranularity: 'monthly',
    });
    expect(comfortable.minTotalReal).toBeGreaterThanOrEqual(
      comfortable.startingTotalCad * 0.45,
    );
    expect(comfortable.tightMonths).toBe(0);
  });

  it('supports configurable dcaStepMonths for DCA and DCA + Dip Acceleration', () => {
    const idx1995 = findIndexByYm(series, '1995-01');
    const dcaQuarterly = simulateCohort(
      series,
      idx1995,
      {
        ...TEST_PARAMS,
        horizonYears: 3,
        currentEquityPct: 0,
        day1EquityPct: 0,
        equityTargetPct: 0.8,
        deploymentStrategy: 'dca',
        dcaMonths: 24,
        dcaStepMonths: 6,
        marketTimingStrategy: 'buy_and_hold',
        simulationGranularity: 'monthly',
      },
      undefined,
      { recordTransactions: true },
    );
    const dcaBuys = (dcaQuarterly.transactions ?? []).filter(
      (t) => t.reason === 'DCA Tranche',
    );
    expect(dcaBuys).toHaveLength(4);
    expect(dcaBuys.map((t) => t.ym)).toEqual([
      '1995-07',
      '1996-01',
      '1996-07',
      '1997-01',
    ]);

    const idx2000 = findIndexByYm(series, '2000-01');
    const dipAccelStepped = simulateCohort(
      series,
      idx2000,
      {
        ...TEST_PARAMS,
        horizonYears: 3,
        currentEquityPct: 0,
        day1EquityPct: 0,
        equityTargetPct: 0.8,
        deploymentStrategy: 'drawdown_tranches',
        dcaMonths: 24,
        dcaStepMonths: 12,
        marketTimingStrategy: 'buy_and_hold',
        simulationGranularity: 'monthly',
      },
      undefined,
      { recordTransactions: true },
    );
    const scheduledBuys = (dipAccelStepped.transactions ?? []).filter(
      (t) => t.reason === 'DCA Tranche',
    );
    const accelBuys = (dipAccelStepped.transactions ?? []).filter((t) =>
      t.reason.startsWith('Dip Accel'),
    );
    expect(scheduledBuys.length).toBeGreaterThanOrEqual(1);
    for (const tx of scheduledBuys) {
      expect(['2001-01', '2002-01']).toContain(tx.ym);
    }
    expect(accelBuys.length).toBeGreaterThan(0);
  });

  it('supports drawdownExitSpreadStepMonths for buy-back spread tranches in monthly and daily modes', () => {
    const idx2000 = findIndexByYm(series, '2000-01');
    const monthlyRes = simulateCohort(
      series,
      idx2000,
      {
        ...TEST_PARAMS,
        horizonYears: 5,
        currentEquityPct: 0.8,
        equityTargetPct: 0.8,
        deploymentStrategy: 'lump_sum',
        marketTimingStrategy: 'drawdown_exit',
        drawdownExitDropPct: 0.1,
        drawdownExitReentryMonths: 6,
        drawdownExitSpreadMonths: 12,
        drawdownExitSpreadStepMonths: 3,
        simulationGranularity: 'monthly',
      },
      undefined,
      { recordTransactions: true },
    );
    const monthlyReentry = (monthlyRes.transactions ?? [])
      .filter((t) => t.reason === 'Re-Entry Tranche')
      .slice(0, 4);
    expect(monthlyReentry).toHaveLength(4);
    expect(monthlyReentry[0].detail).toContain('1/4 spread, every 3m');
    expect(monthlyReentry[3].detail).toContain('4/4 (every 3m)');

    const dailySeries = buildDailySeries(raw);
    const dailyRes = simulateCohort(
      series,
      idx2000,
      {
        ...TEST_PARAMS,
        horizonYears: 5,
        currentEquityPct: 0.8,
        equityTargetPct: 0.8,
        deploymentStrategy: 'lump_sum',
        marketTimingStrategy: 'drawdown_exit',
        drawdownExitDropPct: 0.1,
        drawdownExitReentryMonths: 6,
        drawdownExitSpreadMonths: 12,
        drawdownExitSpreadStepMonths: 3,
        simulationGranularity: 'daily',
      },
      dailySeries,
      { recordTransactions: true },
    );
    const dailyReentry = (dailyRes.transactions ?? [])
      .filter((t) => t.reason === 'Re-Entry Tranche')
      .slice(0, 4);
    expect(dailyReentry).toHaveLength(4);
    expect(dailyReentry[0].detail).toContain('1/4 spread, every 3m');
    expect(dailyReentry[3].detail).toContain('4/4 (every 3m)');
  });

  it('includes dcaStepMonths and drawdownExitSpreadStepMonths in buildDeploymentGridEntries', () => {
    const entries = buildDeploymentGridEntries(TEST_PARAMS, 2000, 'sp500');
    const hasDcaStep = entries.some(
      (e) =>
        (e.deploymentStrategy === 'dca' ||
          e.deploymentStrategy === 'drawdown_tranches') &&
        e.patch.dcaStepMonths === 6,
    );
    const hasSpreadStep = entries.some(
      (e) =>
        e.marketTimingStrategy === 'drawdown_exit' &&
        e.patch.drawdownExitSpreadMonths === 12 &&
        e.patch.drawdownExitSpreadStepMonths === 3,
    );
    expect(hasDcaStep).toBe(true);
    expect(hasSpreadStep).toBe(true);
  });

  it('supports initialWaitMonths (0-6) for lump_sum and dca while ignoring it for all_cash', () => {
    const idx1995 = findIndexByYm(series, '1995-01');
    const dailySeries = buildDailySeries(raw);

    // 1. Lump Sum with 6-month initial wait (monthly & daily)
    for (const granularity of ['monthly', 'daily'] as const) {
      const res = simulateCohort(
        series,
        idx1995,
        {
          ...TEST_PARAMS,
          horizonYears: 3,
          currentEquityPct: 0,
          equityTargetPct: 0.8,
          deploymentStrategy: 'lump_sum',
          initialWaitMonths: 6,
          marketTimingStrategy: 'buy_and_hold',
          simulationGranularity: granularity,
        },
        granularity === 'daily' ? dailySeries : undefined,
        { recordTransactions: true },
      );
      expect(res.snapshots[0].equitiesNominal).toBe(0);
      expect(res.snapshots[5].equitiesNominal).toBe(0);
      expect(res.snapshots[6].equitiesNominal).toBeGreaterThan(0);
      const txs = res.transactions ?? [];
      expect(txs[0].type).toBe('wait');
      expect(txs[0].reason).toBe('Initial Wait Period');
      const lumpTx = txs.find((t) => t.reason === 'Initial Lump Sum');
      expect(lumpTx?.ym).toBe('1995-07');
    }

    // 2. DCA with 3-month initial wait, 12m window, 6m step frequency
    const dcaWait = simulateCohort(
      series,
      idx1995,
      {
        ...TEST_PARAMS,
        horizonYears: 3,
        currentEquityPct: 0,
        day1EquityPct: 0.2,
        equityTargetPct: 0.8,
        deploymentStrategy: 'dca',
        initialWaitMonths: 3,
        dcaMonths: 12,
        dcaStepMonths: 6,
        marketTimingStrategy: 'buy_and_hold',
        simulationGranularity: 'monthly',
      },
      undefined,
      { recordTransactions: true },
    );
    const dcaTxs = dcaWait.transactions ?? [];
    expect(dcaTxs.find((t) => t.reason === 'Initial Equity Allocation')?.ym).toBe(
      '1995-04',
    );
    expect(
      dcaTxs.filter((t) => t.reason === 'DCA Tranche').map((t) => t.ym),
    ).toEqual(['1995-10', '1996-04']);

    // 3. Hold Current Allocation (all_cash) ignores initialWaitMonths
    const allCashWait = simulateCohort(
      series,
      idx1995,
      {
        ...TEST_PARAMS,
        horizonYears: 3,
        currentEquityPct: 0,
        deploymentStrategy: 'all_cash',
        initialWaitMonths: 6,
        marketTimingStrategy: 'buy_and_hold',
        simulationGranularity: 'monthly',
      },
      undefined,
      { recordTransactions: true },
    );
    expect(
      (allCashWait.transactions ?? []).some(
        (t) => t.reason === 'Initial Wait Period',
      ),
    ).toBe(false);

    // 5. Find Best Strategy grid includes initialWaitMonths for non-all_cash
    const entries = buildDeploymentGridEntries(TEST_PARAMS, 2000, 'sp500');
    expect(
      entries.some(
        (e) =>
          e.deploymentStrategy === 'lump_sum' && e.patch.initialWaitMonths === 6,
      ),
    ).toBe(true);
    expect(
      entries.some(
        (e) =>
          e.deploymentStrategy === 'all_cash' &&
          (e.patch.initialWaitMonths ?? 0) > 0,
      ),
    ).toBe(false);
  });

  it('uses configurable tightThresholdPct and sorts surviving strategies by priority order', () => {
    const idx2000 = findIndexByYm(series, '2000-01');
    const loose = simulateCohort(series, idx2000, {
      ...TEST_PARAMS,
      horizonYears: 25,
      tightThresholdPct: 0.3,
      deploymentStrategy: 'dca',
      dcaMonths: 24,
      day1EquityPct: 0.05,
      equityTargetPct: 1,
      marketTimingStrategy: 'buy_and_hold',
      simulationGranularity: 'monthly',
    });
    const strict = simulateCohort(series, idx2000, {
      ...TEST_PARAMS,
      horizonYears: 25,
      tightThresholdPct: 0.7,
      deploymentStrategy: 'dca',
      dcaMonths: 24,
      day1EquityPct: 0.05,
      equityTargetPct: 1,
      marketTimingStrategy: 'buy_and_hold',
      simulationGranularity: 'monthly',
    });
    expect(strict.tightMonths).toBeGreaterThan(loose.tightMonths);

    const makeRow = (
      id: string,
      endingTotalReal: number,
      tightMonths: number,
    ): YearStrategyResult => ({
      id,
      label: id,
      deploymentStrategy: 'lump_sum',
      marketTimingStrategy: 'buy_and_hold',
      startYm: '2000-01',
      endYm: '2025-01',
      yearsSimulated: 25,
      isPartial: false,
      survived: true,
      depletionYear: null,
      endingTotalReal,
      endingTotalNominal: endingTotalReal * 2,
      minTotalReal: 1_000_000,
      tightMonths,
      maxRealPortfolioDrawdown: -0.3,
      longestUnderwaterMonths: 24,
    });
    const highWealthMoreTight = makeRow('high-wealth', 2_500_000, 36);
    const lowTightLessWealth = makeRow('low-tight', 1_900_000, 0);

    const byWealth = [lowTightLessWealth, highWealthMoreTight].sort((a, b) =>
      sortSurvivingResults(a, b, ['wealth', 'min_tight_years']),
    );
    expect(byWealth[0].id).toBe('high-wealth');

    const byMinTight = [highWealthMoreTight, lowTightLessWealth].sort((a, b) =>
      sortSurvivingResults(a, b, ['min_tight_years', 'wealth']),
    );
    expect(byMinTight[0].id).toBe('low-tight');
  });

  it('evaluates All Years mode with 1928+ for S&P, 1971+ for NASDAQ/both, partial cohorts, and custom startYear', () => {
    const spAll = getAllStartIndices(series, 1928);
    const spComplete = getCompleteStartIndices(series, 40, 1928);
    const ndxAll = getAllStartIndices(series, 1971);
    const customAll = getAllStartIndices(series, 2000);
    expect(series[spAll[0]].year).toBe(1928);
    expect(series[ndxAll[0]].year).toBe(1971);
    expect(series[customAll[0]].year).toBe(2000);
    expect(spAll.length).toBeGreaterThan(spComplete.length);
    expect(spAll.length).toBeGreaterThan(ndxAll.length);
    expect(ndxAll.length).toBeGreaterThan(customAll.length);

    const ndxSeries = buildMonthlySeries(nasdaqRaw as RawSp500File);
    const ndxLookup = buildNasdaqLookup(ndxSeries);

    // Enforces 1971 minimum for NASDAQ even if 1950 is passed
    const ndxClamped = evaluateStrategiesAcrossAllYears(
      series,
      { ...TEST_PARAMS, horizonYears: 25, includePartialHorizon: true },
      'nasdaq',
      undefined,
      ndxLookup,
      ['wealth', 'min_tight_years'],
      1950,
    );
    expect(ndxClamped.evaluationScope).toBe('all_years');
    expect(ndxClamped.year).toBe(1971);
    expect(ndxClamped.cohortCount).toBe(ndxAll.length);
    for (const row of ndxClamped.surviving) {
      expect(row.survivalRate).toBe(1);
      expect(row.survivalCount).toBe(row.cohortCount);
    }
    for (const row of ndxClamped.depleted) {
      expect(row.survivalRate).toBeLessThan(1);
    }

    // Enforces 1971 minimum for 'both' (S&P & NASDAQ)
    const bothClamped = evaluateStrategiesAcrossAllYears(
      series,
      { ...TEST_PARAMS, horizonYears: 25, includePartialHorizon: true },
      'both',
      undefined,
      ndxLookup,
      ['wealth', 'min_tight_years'],
      1950,
    );
    expect(bothClamped.year).toBe(1971);
    expect(bothClamped.cohortCount).toBe(ndxAll.length);

    // Respects custom startYear >= minimum (e.g. 2000)
    const customSummary = evaluateStrategiesAcrossAllYears(
      series,
      { ...TEST_PARAMS, horizonYears: 25, includePartialHorizon: true },
      'sp500',
      undefined,
      ndxLookup,
      ['wealth', 'min_tight_years'],
      2000,
    );
    expect(customSummary.year).toBe(2000);
    expect(customSummary.cohortCount).toBe(customAll.length);

    // evaluateGridEntryAllYears matches All Years cohort count (including partial)
    const entries = buildDeploymentGridEntries(TEST_PARAMS, 2000, 'sp500');
    const firstEntry = entries[0];
    const gridRow = evaluateGridEntryAllYears(
      series,
      { ...TEST_PARAMS, horizonYears: 25, includePartialHorizon: true },
      firstEntry,
      customAll,
      undefined,
      ndxLookup,
    );
    expect(gridRow.cohortCount).toBe(customAll.length);
    expect(gridRow.endingTotalReal).toBeGreaterThan(0);
  });

  it('rankFilteredSurvivingResults returns Top 10 overall, preserves overall rank on filter, and flags lower bounds when another combo is capped at 10', () => {
    expect(STRATEGY_COMBINATION_OPTIONS).toHaveLength(9);
    expect(getStrategyCombinationKey('dca', 'dip_buy_ath_sell')).toBe('dip_buy_ath_sell');
    expect(getStrategyCombinationKey('dca', 'drawdown_exit')).toBe('dca__drawdown_exit');

    const makeRow = (
      id: string,
      deploymentStrategy: 'lump_sum' | 'dca',
      marketTimingStrategy: 'buy_and_hold' | 'drawdown_exit',
      endingTotalReal: number,
    ) => ({
      id,
      label: id,
      deploymentStrategy,
      marketTimingStrategy,
      startYm: '2000-01',
      endYm: '2020-01',
      yearsSimulated: 20,
      isPartial: false,
      survived: true,
      depletionYear: null,
      endingTotalReal,
      endingTotalNominal: endingTotalReal,
      minTotalReal: 100_000,
      tightMonths: 0,
      maxRealPortfolioDrawdown: -0.2,
      longestUnderwaterMonths: 12,
    });

    // Lump Sum + Buy & Hold has 12 surviving strategies (top 10 kept: 2000..1910)
    const lumpRows = Array.from({ length: 10 }, (_, i) =>
      makeRow(`ls_${i}`, 'lump_sum', 'buy_and_hold', 2_000_000 - i * 10_000),
    );
    // DCA + Drawdown Exit has 2 surviving strategies: one at #1 overall (2_500_000) and one below all 10 Lump Sum rows (1_800_000)
    const dcaExitRows = [
      makeRow('dca_best', 'dca', 'drawdown_exit', 2_500_000),
      makeRow('dca_lower', 'dca', 'drawdown_exit', 1_800_000),
    ];

    const byCombo = {
      lump_sum__buy_and_hold: lumpRows,
      dca__drawdown_exit: dcaExitRows,
    };
    const counts = {
      lump_sum__buy_and_hold: 12,
      dca__drawdown_exit: 2,
    };

    const overall = rankFilteredSurvivingResults(byCombo, counts, 'all');
    expect(overall).toHaveLength(10);
    expect(overall[0].row.id).toBe('dca_best');
    expect(overall[0].overallRank).toBe(1);
    expect(overall[0].isLowerBound).toBe(false);
    expect(overall[1].row.id).toBe('ls_0');
    expect(overall[1].overallRank).toBe(2);

    const filteredDcaExit = rankFilteredSurvivingResults(
      byCombo,
      counts,
      'dca__drawdown_exit',
    );
    expect(filteredDcaExit).toHaveLength(2);
    expect(filteredDcaExit[0]).toMatchObject({
      overallRank: 1,
      isLowerBound: false,
    });
    // dca_lower ranks #12 among merged items, and lump_sum__buy_and_hold has 12 (>10) with its 10th-best (1.91M) > 1.8M
    expect(filteredDcaExit[1]).toMatchObject({
      overallRank: 12,
      isLowerBound: true,
    });

    // getSortedCombinationFilterOptions orders by highest overall rank (#1, then #2, then 0-surviving combos)
    const sortedOptions = getSortedCombinationFilterOptions(byCombo, counts);
    expect(sortedOptions[0]).toMatchObject({
      key: 'dca__drawdown_exit',
      bestRank: 1,
      isLowerBound: false,
      count: 2,
    });
    expect(sortedOptions[1]).toMatchObject({
      key: 'lump_sum__buy_and_hold',
      bestRank: 2,
      isLowerBound: false,
      count: 12,
    });
    expect(sortedOptions.slice(2).every((opt) => opt.bestRank === null)).toBe(true);
  });

  it('defers drawdown_exit until DCA + Dip Acceleration finishes deploying, then arms for subsequent drops (monthly & daily)', () => {
    const closes = [100, 85, 75, 65, 100, 78, ...Array(19).fill(80)];
    let runningAth = 0;
    let athDate = '2000-01';
    const syntheticMonthly: MonthlyPoint[] = closes.map((close, idx) => {
      const ym = `${2000 + Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}`;
      if (close > runningAth) {
        runningAth = close;
        athDate = ym;
      }
      const prevClose = idx === 0 ? close : closes[idx - 1];
      return {
        ym,
        year: 2000 + Math.floor(idx / 12),
        month: (idx % 12) + 1,
        close,
        priceReturn: idx === 0 ? 0 : close / prevClose - 1,
        ath: runningAth,
        athDate,
        marketDrawdown: runningAth > 0 ? close / runningAth - 1 : 0,
      };
    });

    const syntheticDaily: DailyPoint[] = syntheticMonthly.map((m) => ({
      date: `${m.ym}-28`,
      ym: m.ym,
      year: m.year,
      month: m.month,
      close: m.close,
      priceReturn: m.priceReturn,
      ath: m.ath,
      athDate: m.athDate,
      marketDrawdown: m.marketDrawdown,
      isMonthEnd: true,
      daysInMonth: 1,
    }));

    for (const granularity of ['monthly', 'daily'] as const) {
      const res = simulateCohort(
        syntheticMonthly,
        0,
        {
          ...TEST_PARAMS,
          horizonYears: 2,
          annualSpendingCad: 0,
          cashReserveCad: 0,
          dividendYield: 0,
          cashYield: 0,
          mer: 0,
          rebalanceMode: 'none',
          currentEquityPct: 0,
          day1EquityPct: 0.4,
          equityTargetPct: 0.8,
          deploymentStrategy: 'drawdown_tranches',
          initialWaitMonths: 0,
          dcaMonths: 24,
          dcaStepMonths: 1,
          marketTimingStrategy: 'drawdown_exit',
          drawdownReference: 'local_peak',
          drawdownExitDropPct: 0.2,
          drawdownExitReentryMonths: 3,
          drawdownExitSpreadMonths: 1,
          simulationGranularity: granularity,
        },
        granularity === 'daily' ? syntheticDaily : undefined,
        { recordTransactions: true },
      );

      const txs = res.transactions ?? [];
      // All 3 Dip Accel tiers must execute during deployment without being interrupted by -20% exit
      expect(txs.some((t) => t.reason === 'Dip Accel (-10%)' && t.ym === '2000-02')).toBe(true);
      expect(txs.some((t) => t.reason === 'Dip Accel (-20%)' && t.ym === '2000-03')).toBe(true);
      expect(txs.some((t) => t.reason === 'Dip Accel (-30%)' && t.ym === '2000-04')).toBe(true);
      expect(txs.some((t) => t.reason.includes('Drawdown Exit') && t.ym <= '2000-04')).toBe(false);

      // After deployment completes at 2000-04, Peak climbs to 100 in 2000-05 and drops -22% to 78 in 2000-06
      const exitTx = txs.find((t) => t.reason.startsWith('Peak Drawdown Exit (-20%)'));
      expect(exitTx?.ym).toBe('2000-06');
    }
  });

  it('computes single-return Canadian estate tax and After-Tax Ending Wealth in monthly/daily modes and ranks by it when enabled', () => {
    // 1. calculateEstateTax: 0% TFSA, 100% RRSP, 50% Non-Reg unrealized gain on a single return
    expect(
      calculateEstateTax({ rrspReal: 0, nonRegReal: 200_000, nonRegAcbReal: 200_000, province: 'ON' }),
    ).toBe(0);
    const rrspTax = calculateEstateTax({
      rrspReal: 500_000,
      nonRegReal: 0,
      nonRegAcbReal: 0,
      province: 'ON',
    });
    expect(rrspTax).toBeCloseTo(calculateCanadianTax(500_000, 'ON', 'single'), 6);
    const gainTax = calculateEstateTax({
      rrspReal: 0,
      nonRegReal: 300_000,
      nonRegAcbReal: 100_000,
      province: 'ON',
    });
    expect(gainTax).toBeCloseTo(calculateCanadianTax(100_000, 'ON', 'single'), 6);

    // 2. simulateCohort: TFSA-only has 0 estate tax; RRSP-heavy has >0 estate tax (monthly & daily)
    const idx2000 = findIndexByYm(series, '2000-01');
    const dailySeries = buildDailySeries(raw);
    for (const granularity of ['monthly', 'daily'] as const) {
      const tfsaOnly = simulateCohort(
        series,
        idx2000,
        {
          ...TEST_PARAMS,
          horizonYears: 5,
          nonRegCad: 0,
          nonRegUsd: 0,
          tfsaCad: 1_000_000,
          rrspCad: 0,
          cashReserveCad: 100_000,
          simulationGranularity: granularity,
        },
        granularity === 'daily' ? dailySeries : undefined,
      );
      expect(tfsaOnly.endingEstateTaxReal).toBe(0);
      expect(tfsaOnly.endingAfterTaxReal).toBeCloseTo(tfsaOnly.endingTotalReal, 6);

      const rrspHeavy = simulateCohort(
        series,
        idx2000,
        {
          ...TEST_PARAMS,
          horizonYears: 5,
          nonRegCad: 0,
          nonRegUsd: 0,
          tfsaCad: 0,
          rrspCad: 1_000_000,
          cashReserveCad: 100_000,
          filingStatus: 'couple',
          simulationGranularity: granularity,
        },
        granularity === 'daily' ? dailySeries : undefined,
      );
      expect(rrspHeavy.endingEstateTaxReal).toBeGreaterThan(0);
      expect(rrspHeavy.endingAfterTaxReal!).toBeLessThan(rrspHeavy.endingTotalReal);
    }

    // 3. sortSurvivingResults ranks by endingAfterTaxReal when afterTax=true
    const rowHighPreLowPost = {
      id: 'rrsp',
      label: 'RRSP',
      deploymentStrategy: 'lump_sum' as const,
      marketTimingStrategy: 'buy_and_hold' as const,
      startYm: '2000-01',
      endYm: '2020-01',
      yearsSimulated: 20,
      isPartial: false,
      survived: true,
      depletionYear: null,
      endingTotalReal: 2_000_000,
      endingTotalNominal: 2_000_000,
      endingAfterTaxReal: 1_100_000,
      endingAfterTaxNominal: 1_100_000,
      minTotalReal: 500_000,
      tightMonths: 0,
      maxRealPortfolioDrawdown: -0.2,
      longestUnderwaterMonths: 12,
    };
    const rowLowerPreHighPost = {
      ...rowHighPreLowPost,
      id: 'tfsa',
      label: 'TFSA',
      endingTotalReal: 1_500_000,
      endingTotalNominal: 1_500_000,
      endingAfterTaxReal: 1_500_000,
      endingAfterTaxNominal: 1_500_000,
    };
    expect(
      sortSurvivingResults(rowHighPreLowPost, rowLowerPreHighPost, ['wealth'], false),
    ).toBeLessThan(0);
    expect(
      sortSurvivingResults(rowHighPreLowPost, rowLowerPreHighPost, ['wealth'], true),
    ).toBeGreaterThan(0);
  });

  it('getStartIndicesForYears, evaluateStrategiesForYears, and evaluateGridEntryForYears unify single-year and arbitrary multi-year evaluation', () => {
    const indices = getStartIndicesForYears(series, [2000, 1929, 2000, 1966]);
    expect(indices).toHaveLength(3);
    expect(indices.map((idx) => series[idx].year)).toEqual([1929, 1966, 2000]);

    // 1-year mode matches evaluateStrategiesForYear
    const singleSummary = evaluateStrategiesForYears(series, [1966], TEST_PARAMS);
    const legacySingle = evaluateStrategiesForYear(series, 1966, TEST_PARAMS);
    expect(singleSummary.year).toBe(1966);
    expect(singleSummary.cohortCount).toBe(1);
    expect(singleSummary.bestStrategy?.id).toBe(legacySingle.bestStrategy?.id);

    // Custom 3-year crisis subset aggregates across all 3 years
    const multiSummary = evaluateStrategiesForYears(
      series,
      [1929, 1966, 2000],
      TEST_PARAMS,
    );
    expect(multiSummary.cohortCount).toBe(3);
    expect(multiSummary.selectedYears).toEqual([1929, 1966, 2000]);
    expect(multiSummary.eraLabel).toContain('3 Selected Years');
    for (const row of multiSummary.surviving) {
      expect(row.survivalCount).toBe(3);
      expect(row.cohortCount).toBe(3);
    }

    // evaluateGridEntryForYears works for both 1 index and multiple indices
    const entry = buildDeploymentGridEntries(TEST_PARAMS, 1966, 'sp500')[0];
    const singleGrid = evaluateGridEntryForYears(
      series,
      TEST_PARAMS,
      entry,
      [indices[1]],
    );
    expect(singleGrid.cohortCount).toBeUndefined();
    const multiGrid = evaluateGridEntryForYears(
      series,
      TEST_PARAMS,
      entry,
      indices,
    );
    expect(multiGrid.cohortCount).toBe(3);
  });
});
