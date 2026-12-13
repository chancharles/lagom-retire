/**
 * Golden-master regression for the account ledger.
 *
 * Every scenario runs the full simulator with transaction recording enabled and
 * digests the complete transaction log plus the month-by-month balances. These
 * digests were captured BEFORE the command/ledger refactor, so any behavioural
 * drift in how commands are generated or applied shows up here.
 */
import { describe, expect, it } from 'vitest';
import sp500Raw from '../../../data/sp500.json';
import { buildDailySeries, buildMonthlySeries, findIndexByYm } from './sp500';
import { DEFAULT_PARAMS, simulateCohort } from './simulator';
import type {
  RawSp500File,
  ScheduledExpenseCommand,
  SimulationParams,
} from './types';

const raw = sp500Raw as RawSp500File;
const series = buildMonthlySeries(raw);
const dailySeries = buildDailySeries(raw);

const BASE: SimulationParams = {
  ...DEFAULT_PARAMS,
  nonRegCad: 1_000_000,
  nonRegUsd: 600_000,
  tfsaCad: 300_000,
  rrspCad: 300_000,
  cashReserveCad: 500_000,
  annualSpendingCad: 80_000,
  horizonYears: 12,
  simulationGranularity: 'monthly',
};

const EXPENSES: ScheduledExpenseCommand[] = [
  { id: 'reno', yearsAfterStart: 1.5, description: 'Renovation', amountNominal: 50_000 },
  { id: 'car', yearsAfterStart: 3, description: 'Car', amountNominal: 40_000 },
  { id: 'gift', yearsAfterStart: 6.25, description: 'Gift', amountNominal: 25_000 },
];
const HUGE: ScheduledExpenseCommand[] = [
  { id: 'huge', yearsAfterStart: 2, description: 'Huge', amountNominal: 9_000_000 },
];

interface Scenario {
  name: string;
  ym: string;
  patch: Partial<SimulationParams>;
  expenses?: ScheduledExpenseCommand[];
}

export const SCENARIOS: Scenario[] = [
  { name: 'monthly-default', ym: '1966-01', patch: {}, expenses: EXPENSES },
  { name: 'monthly-cash-bucket-dynamic', ym: '1929-09', patch: { withdrawalStrategy: 'cash_bucket', cashReserveMode: 'dynamic_bucket' }, expenses: EXPENSES },
  { name: 'monthly-spend-first', ym: '1929-09', patch: { withdrawalStrategy: 'fixed', cashReserveMode: 'spend_first' }, expenses: EXPENSES },
  { name: 'monthly-guardrails', ym: '1973-01', patch: { withdrawalStrategy: 'cash_bucket_guardrails' }, expenses: EXPENSES },
  { name: 'monthly-dca', ym: '1999-01', patch: { deploymentStrategy: 'dca', currentEquityPct: 0.2, dcaMonths: 12, dcaStepMonths: 1 }, expenses: EXPENSES },
  { name: 'monthly-drawdown-tranches', ym: '2000-01', patch: { deploymentStrategy: 'drawdown_tranches', currentEquityPct: 0.2 }, expenses: EXPENSES },
  { name: 'monthly-glidepath-threshold', ym: '1987-01', patch: { deploymentStrategy: 'glidepath', currentEquityPct: 0.3, rebalanceMode: 'threshold' }, expenses: EXPENSES },
  { name: 'monthly-cash-bucket-1973', ym: '1973-01', patch: { withdrawalStrategy: 'cash_bucket', cashReserveMode: 'dynamic_bucket' }, expenses: EXPENSES },
  { name: 'monthly-drawdown-exit', ym: '2000-01', patch: { marketTimingStrategy: 'drawdown_exit' }, expenses: EXPENSES },
  { name: 'monthly-dip-buy-ath-sell', ym: '2000-01', patch: { marketTimingStrategy: 'dip_buy_ath_sell' }, expenses: EXPENSES },
  { name: 'monthly-tfsa-first', ym: '1966-01', patch: { withdrawalOrder: ['tfsa', 'rrsp', 'non_reg'] }, expenses: EXPENSES },
  { name: 'monthly-unfunded', ym: '1929-09', patch: { cashReserveCad: 0 }, expenses: HUGE },
  { name: 'monthly-no-expenses', ym: '1966-01', patch: {} },
  { name: 'daily-default', ym: '1966-01', patch: { simulationGranularity: 'daily' }, expenses: EXPENSES },
  { name: 'daily-cash-bucket-dynamic', ym: '1929-09', patch: { simulationGranularity: 'daily', withdrawalStrategy: 'cash_bucket' }, expenses: EXPENSES },
  { name: 'daily-guardrails-1973', ym: '1973-01', patch: { simulationGranularity: 'daily', withdrawalStrategy: 'cash_bucket_guardrails' }, expenses: EXPENSES },
  { name: 'daily-drawdown-exit', ym: '2000-01', patch: { simulationGranularity: 'daily', marketTimingStrategy: 'drawdown_exit' }, expenses: EXPENSES },
  { name: 'daily-dip-buy-ath-sell', ym: '2000-01', patch: { simulationGranularity: 'daily', marketTimingStrategy: 'dip_buy_ath_sell' }, expenses: EXPENSES },
  { name: 'daily-dca', ym: '1999-01', patch: { simulationGranularity: 'daily', deploymentStrategy: 'dca', currentEquityPct: 0.2, dcaMonths: 12 }, expenses: EXPENSES },
  { name: 'daily-unfunded', ym: '1929-09', patch: { simulationGranularity: 'daily', cashReserveCad: 0 }, expenses: HUGE },
];

export function round(value: unknown): unknown {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 1e4) / 1e4 : String(value);
  if (Array.isArray(value)) return value.map(round);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, round(v)]));
  }
  return value;
}

function digest(value: unknown): string {
  // Two independent 32-bit FNV-1a style hashes of the rounded JSON.
  const text = JSON.stringify(round(value));
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
    h2 ^= h2 >>> 13;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}:${text.length}`;
}

export function runScenario(s: Scenario) {
  const params = { ...BASE, ...s.patch };
  const cohort = simulateCohort(
    series,
    findIndexByYm(series, s.ym),
    params,
    dailySeries,
    { recordTransactions: true, scheduledExpenses: s.expenses },
  );
  return cohort;
}

describe('account ledger golden master', () => {
  for (const scenario of SCENARIOS) {
    it(`${scenario.name} is unchanged`, () => {
      const cohort = runScenario(scenario);
      const transactions = cohort.transactions ?? [];
      const typeCounts: Record<string, number> = {};
      for (const tx of transactions) typeCounts[tx.type] = (typeCounts[tx.type] ?? 0) + 1;

      expect({
        txCount: transactions.length,
        typeCounts,
        transactionsDigest: digest(transactions),
        snapshotsDigest: digest(cohort.snapshots),
        endingTotalReal: Math.round(cohort.endingTotalReal),
        depleted: cohort.snapshots.some((x) => x.fundingSource === 'depleted'),
      }).toMatchSnapshot();
    });
  }
});
