import { describe, expect, it } from 'vitest';
import sp500Raw from '../../../data/sp500.json';
import {
  applyAnnualTaxOnLedger,
  applyCashReserveRefillOnLedger,
  applyExpenseOnLedger,
  applyMarketReturnToLedger,
  assertBalancedPostings,
  createDoubleEntryLedger,
  createIncomeAccumulator,
  executeTradeOnLedger,
  flushIncomeOnLedger,
  generateAnnualTaxCommand,
  generateAutoCashReserveRefillCommand,
  projectTransactions,
  recordWaitOnLedger,
} from './accountLedger';
import type { LedgerClock } from './accountLedger';
import { calculateCanadianTax } from './canadianTax';
import { buildDailySeries, buildMonthlySeries, findIndexByYm } from './sp500';
import { DEFAULT_PARAMS, simulateCohort } from './simulator';
import type {
  RawSp500File,
  ScheduledExpenseCommand,
  SimulationParams,
} from './types';

const CLOCK: LedgerClock = {
  date: '2030-05-15',
  ym: '2030-05',
  close: 4200,
  cpiFactor: 2,
};

function makeLedger(
  overrides: Partial<{
    equities: number;
    undeployedCash: number;
    cashReserve: number;
    non_reg: number;
    tfsa: number;
    rrsp: number;
    nonRegAcb: number;
  }> = {},
) {
  const equities = overrides.equities ?? 600;
  const undeployedCash = overrides.undeployedCash ?? 400;
  const cashReserve = overrides.cashReserve ?? 200;
  const non_reg = overrides.non_reg ?? 500;
  const tfsa = overrides.tfsa ?? 300;
  const rrsp = overrides.rrsp ?? 200;
  const nonRegAcb = overrides.nonRegAcb ?? 250;

  return createDoubleEntryLedger({
    equities,
    undeployedCash,
    cashReserve,
    accountBalances: { non_reg, tfsa, rrsp },
    nonRegAcb,
    date: '2030-01-01',
    ym: '2030-01',
    close: 4000,
    recordJournal: true,
  });
}

describe('DoubleEntryLedger invariants', () => {
  it('rejects unbalanced asset or wrapper postings and non-finite amounts', () => {
    expect(() =>
      assertBalancedPostings(
        [
          { account: 'asset:equities', amount: 100 },
          { account: 'asset:undeployed_cash', amount: -99 },
        ],
        'test asset',
      ),
    ).toThrow(/Unbalanced test asset postings/);

    expect(() =>
      assertBalancedPostings(
        [
          { account: 'asset:equities', amount: Number.NaN },
          { account: 'asset:undeployed_cash', amount: 0 },
        ],
        'nan',
      ),
    ).toThrow(/Non-finite nan posting/);

    expect(() =>
      assertBalancedPostings(
        [
          { account: 'wrapper:non_reg', amount: Number.POSITIVE_INFINITY },
          { account: 'wrapper:tfsa', amount: -10 },
        ],
        'inf',
      ),
    ).toThrow(/Non-finite inf posting/);
  });

  it('posts a balanced opening_balance entry and detects asset/wrapper mismatches', () => {
    const ledger = makeLedger();
    ledger.assertTrialBalance();
    expect(ledger.journal).toHaveLength(1);
    expect(ledger.journal![0].kind).toBe('opening_balance');
    expect(ledger.equities).toBe(600);
    expect(ledger.undeployedCash).toBe(400);
    expect(ledger.cashReserve).toBe(200);
    expect(ledger.accountBalances).toEqual({ non_reg: 500, tfsa: 300, rrsp: 200 });
    expect(projectTransactions(ledger.journal!)).toEqual([]);

    const mismatched = createDoubleEntryLedger({
      equities: 600,
      undeployedCash: 400,
      cashReserve: 200,
      accountBalances: { non_reg: 400, tfsa: 300, rrsp: 200 },
      nonRegAcb: 200,
      date: '2030-01-01',
      ym: '2030-01',
      close: 4000,
    });
    const check = mismatched.verifyTrialBalance();
    expect(check.ok).toBe(false);
    expect(check.errors.some((e) => e.includes('Investable vs tax-wrapper mismatch'))).toBe(true);
  });
});

describe('DoubleEntryLedger per-command verification', () => {
  it('market_return: applies positive and negative returns, dividends, interest, and updates ACB', () => {
    const ledger = makeLedger();
    const income = createIncomeAccumulator();

    applyMarketReturnToLedger(
      ledger,
      { equityReturn: 0.1, cashReturn: 0.02, blendedDivRate: 0.02 },
      CLOCK,
      income,
    );
    ledger.assertTrialBalance();

    expect(ledger.equities).toBeCloseTo(660, 8);
    expect(ledger.undeployedCash).toBeCloseTo(408, 8);
    expect(ledger.cashReserve).toBeCloseTo(204, 8);
    // investable grew 1000 -> 1068 (factor 1.068)
    expect(ledger.accountBalances.non_reg).toBeCloseTo(534, 8);
    expect(ledger.accountBalances.tfsa).toBeCloseTo(320.4, 8);
    expect(ledger.accountBalances.rrsp).toBeCloseTo(213.6, 8);
    // non-reg share = 0.5 -> div = 0.5 * (600 * 0.02) = 6, inv interest = 0.5 * (400 * 0.02) = 4, reserve interest = 200 * 0.02 = 4
    expect(ledger.ytdNonRegDividendsNominal).toBeCloseTo(6, 8);
    expect(ledger.ytdNonRegInterestNominal).toBeCloseTo(8, 8);
    expect(ledger.nonRegAcb).toBeCloseTo(260, 8);
    expect(income.dividendsTotal).toBeCloseTo(12, 8);
    expect(income.interest).toBeCloseTo(12, 8);
    // market_return is internal -> no UI transaction
    expect(projectTransactions(ledger.journal!)).toEqual([]);

    // Negative return
    applyMarketReturnToLedger(
      ledger,
      { equityReturn: -0.2, cashReturn: 0, blendedDivRate: 0 },
      CLOCK,
      income,
    );
    ledger.assertTrialBalance();
    expect(ledger.equities).toBeCloseTo(528, 8);
  });

  it('buy & sell: executes full and clamped trades, realizes non-reg gains, and projects UI transactions', () => {
    const ledger = makeLedger();
    const bought = executeTradeOnLedger(
      ledger,
      { type: 'buy', amount: 150, reason: 'DCA Tranche', detail: 'step 1' },
      CLOCK,
    );
    expect(bought).toBe(150);
    expect(ledger.equities).toBe(750);
    expect(ledger.undeployedCash).toBe(250);
    ledger.assertTrialBalance();

    // Clamped buy when requesting more than undeployedCash
    const clampedBuy = executeTradeOnLedger(
      ledger,
      { type: 'buy', amount: 1000, reason: 'All In' },
      CLOCK,
    );
    expect(clampedBuy).toBe(250);
    expect(ledger.equities).toBe(1000);
    expect(ledger.undeployedCash).toBe(0);
    ledger.assertTrialBalance();

    // Sell with realizeNonRegGain: non_reg is 500/1000 = 0.5, ACB=250 -> gainRatio=0.5
    // Sell 200 -> nonRegSold=100 -> realizedGain=50, nonRegAcb=250+50=300
    const sold = executeTradeOnLedger(
      ledger,
      { type: 'sell', amount: 200, reason: 'Rebalance' },
      CLOCK,
      { realizeNonRegGain: true },
    );
    expect(sold).toBe(200);
    expect(ledger.equities).toBe(800);
    expect(ledger.undeployedCash).toBe(200);
    expect(ledger.ytdNonRegRealizedCapGainsNominal).toBeCloseTo(50, 8);
    expect(ledger.nonRegAcb).toBeCloseTo(300, 8);
    ledger.assertTrialBalance();

    const txs = projectTransactions(ledger.journal!);
    expect(txs.map((t) => [t.type, t.amountNominal, t.amountReal, t.reason])).toEqual([
      ['buy', 150, 75, 'DCA Tranche'],
      ['buy', 250, 125, 'All In'],
      ['sell', 200, 100, 'Rebalance'],
    ]);
    expect(txs[2].remainingAccounts?.nonRegAcbNominal).toBeCloseTo(300, 8);
    expect(txs[2].remainingAccounts?.nonRegAcbReal).toBeCloseTo(150, 8);
  });

  it('cash_reserve_refill: moves investable assets pro rata into cashReserve and projects sell event', () => {
    const ledger = makeLedger({ equities: 600, undeployedCash: 400, cashReserve: 100 });
    const cmd = generateAutoCashReserveRefillCommand({
      state: {
        equities: ledger.equities,
        undeployedCash: ledger.undeployedCash,
        cashReserve: ledger.cashReserve,
      },
      params: {
        cashReserveCad: 3600,
        cashReserveMode: 'dynamic_bucket',
        withdrawalStrategy: 'cash_bucket',
      },
      cpiFactor: 1,
      localDrawdown: 0,
    });
    expect(cmd).not.toBeNull();
    // shortfall=3500, step=3600/36=100, 25% of 1000=250 -> 100
    expect(cmd!.amount).toBeCloseTo(100, 8);

    applyCashReserveRefillOnLedger(ledger, cmd!, CLOCK);
    ledger.assertTrialBalance();
    expect(ledger.equities).toBeCloseTo(540, 8);
    expect(ledger.undeployedCash).toBeCloseTo(360, 8);
    expect(ledger.cashReserve).toBeCloseTo(200, 8);
    expect(ledger.accountBalances.non_reg).toBeCloseTo(450, 8);
    expect(ledger.accountBalances.tfsa).toBeCloseTo(270, 8);
    expect(ledger.accountBalances.rrsp).toBeCloseTo(180, 8);
    expect(ledger.nonRegAcb).toBeCloseTo(225, 8);

    const txs = projectTransactions(ledger.journal!);
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({
      type: 'sell',
      reason: 'Refill Cash Reserve',
      equitiesNominal: 540,
      cashNominal: 360,
    });
    expect(txs[0].amountNominal).toBeCloseTo(100, 8);
  });

  it('withdrawal: handles spend_first reserve, TFSA, RRSP with withholding tax, Non-Reg with ACB, and depleted/unfunded', () => {
    // 1. Spend-first reserve
    const reserveLedger = makeLedger({ cashReserve: 500 });
    const baseParams = {
      withdrawalOrder: ['tfsa', 'rrsp', 'non_reg'] as ('tfsa' | 'rrsp' | 'non_reg')[],
      withdrawalStrategy: 'fixed' as const,
      cashReserveMode: 'spend_first' as const,
      bucketDrawdownThreshold: -0.1,
      province: 'ON' as const,
      filingStatus: 'single' as const,
    };
    const r1 = applyExpenseOnLedger({
      ledger: reserveLedger,
      command: { id: 'g1', description: 'Gift', amountNominal: 300, source: 'scheduled', date: '2030-05-10', appliedDate: '2030-05-15' },
      params: baseParams,
      clock: CLOCK,
      localDrawdown: 0,
    });
    reserveLedger.assertTrialBalance();
    expect(r1.fundedNominal).toBeCloseTo(300, 6);
    expect(r1.fundingSource).toBe('cash_reserve');
    expect(reserveLedger.cashReserve).toBeCloseTo(200, 8);
    expect(projectTransactions(reserveLedger.journal!)[0]).toMatchObject({
      type: 'withdrawal',
      date: '2030-05-10',
      appliedDate: '2030-05-15',
      commandId: 'g1',
      commandSource: 'scheduled',
    });

    // 2. RRSP + Non-Reg with withholding tax & ACB reduction
    const rrspLedger = makeLedger({
      equities: 80_000,
      undeployedCash: 20_000,
      cashReserve: 0,
      non_reg: 50_000,
      tfsa: 0,
      rrsp: 50_000,
      nonRegAcb: 25_000,
    });
    const r2 = applyExpenseOnLedger({
      ledger: rrspLedger,
      command: { description: 'Expense Withdrawal', amountNominal: 60_000, source: 'strategy' },
      params: { ...baseParams, withdrawalOrder: ['rrsp', 'non_reg', 'tfsa'] },
      clock: { ...CLOCK, cpiFactor: 1 },
      localDrawdown: 0,
    });
    rrspLedger.assertTrialBalance();
    expect(r2.fundedNominal).toBeCloseTo(60_000, 4);
    expect(r2.grossWithdrawnNominal).toBeGreaterThan(60_000);
    expect(rrspLedger.accountBalances.rrsp).toBeCloseTo(0, 4);
    expect(rrspLedger.accountBalances.non_reg).toBeLessThan(50_000);
    expect(rrspLedger.nonRegAcb).toBeLessThan(25_000);
    expect(rrspLedger.ytdTaxableIncomeReal).toBeGreaterThan(50_000);

    // 3. Depleted / unfunded
    const smallLedger = makeLedger({
      equities: 100,
      undeployedCash: 0,
      cashReserve: 0,
      non_reg: 0,
      tfsa: 100,
      rrsp: 0,
      nonRegAcb: 0,
    });
    const r3 = applyExpenseOnLedger({
      ledger: smallLedger,
      command: { id: 'big', description: 'Huge', amountNominal: 500, source: 'scheduled' },
      params: baseParams,
      clock: { ...CLOCK, cpiFactor: 1 },
      localDrawdown: 0,
    });
    smallLedger.assertTrialBalance();
    expect(r3.depleted).toBe(true);
    expect(r3.fundingSource).toBe('depleted');
    expect(r3.fundedNominal).toBeCloseTo(100, 6);
    expect(r3.unfundedNominal).toBeCloseTo(400, 6);
    expect(smallLedger.totalWealth).toBeCloseTo(0, 6);
  });

  it('tax: settles annual non-reg tax via cash, equity sell, and cash reserve fallback', () => {
    const ledger = makeLedger({
      equities: 50_000,
      undeployedCash: 200,
      cashReserve: 5_000,
      non_reg: 40_000,
      tfsa: 5_200,
      rrsp: 5_000,
      nonRegAcb: 20_000,
    });
    ledger.addTaxableIncomeReal(40_000);
    const taxCmd = generateAnnualTaxCommand({
      ytdNonRegInterestNominal: 1_000,
      ytdNonRegDividendsNominal: 2_000,
      ytdNonRegRealizedCapGainsNominal: 4_000,
      ytdTaxableIncomeReal: 40_000,
      cpiFactor: 1,
      province: 'ON',
      filingStatus: 'single',
    });
    expect(taxCmd).not.toBeNull();
    const expectedTax =
      calculateCanadianTax(45_000, 'ON', 'single') -
      calculateCanadianTax(40_000, 'ON', 'single');
    expect(taxCmd!.taxNominal).toBeCloseTo(expectedTax, 8);

    applyAnnualTaxOnLedger(ledger, taxCmd!, { ...CLOCK, cpiFactor: 1 });
    ledger.assertTrialBalance();

    expect(ledger.undeployedCash).toBeCloseTo(0, 6);
    expect(ledger.equities).toBeCloseTo(50_000 - (expectedTax - 200), 6);
    expect(ledger.accountBalances.non_reg).toBeCloseTo(40_000 - expectedTax, 6);
    expect(ledger.ytdTaxableIncomeReal).toBeCloseTo(45_000, 6);

    const txs = projectTransactions(ledger.journal!);
    expect(txs.map((t) => t.type)).toEqual(['expense_sell', 'tax']);
    expect(txs[1].taxBreakdown?.taxPaidNominal).toBeCloseTo(expectedTax, 6);
  });

  it('wait, dividend, and interest informational entries project without altering balances', () => {
    const ledger = makeLedger();
    const income = createIncomeAccumulator();
    income.dividendsTotal = 123.45;
    income.interest = 67.89;

    recordWaitOnLedger(ledger, { reason: 'Initial Wait Period', detail: '3 mos' }, CLOCK);
    flushIncomeOnLedger(ledger, income, CLOCK, false);
    ledger.assertTrialBalance();

    expect(ledger.equities).toBe(600);
    expect(ledger.undeployedCash).toBe(400);
    expect(ledger.cashReserve).toBe(200);
    expect(income).toEqual({ dividendsTotal: 0, dividendsNonReg: 0, interest: 0 });

    const txs = projectTransactions(ledger.journal!);
    expect(txs.map((t) => t.type)).toEqual(['wait', 'dividend', 'interest']);
    expect(txs[1].amountNominal).toBeCloseTo(123.45, 6);
    expect(txs[2].amountNominal).toBeCloseTo(67.89, 6);
  });
});

describe('Full-simulation double-entry replay & projection parity', () => {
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

  const SCENARIOS: Array<{
    name: string;
    ym: string;
    patch: Partial<SimulationParams>;
    expenses?: ScheduledExpenseCommand[];
  }> = [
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

  for (const scenario of SCENARIOS) {
    it(`${scenario.name}: replays journal postings from zero to match final snapshot and transactions`, () => {
      const cohort = simulateCohort(
        series,
        findIndexByYm(series, scenario.ym),
        { ...BASE, ...scenario.patch },
        dailySeries,
        {
          recordTransactions: true,
          recordJournal: true,
          scheduledExpenses: scenario.expenses,
        },
      );

      const journal = cohort.journal!;
      expect(journal.length).toBeGreaterThan(0);

      let equities = 0;
      let undeployedCash = 0;
      let cashReserve = 0;
      let nonReg = 0;
      let tfsa = 0;
      let rrsp = 0;
      let wrapperReserve = 0;

      for (const entry of journal) {
        const assetSum = entry.assetPostings.reduce((s, p) => s + p.amount, 0);
        const wrapperSum = entry.wrapperPostings.reduce((s, p) => s + p.amount, 0);
        expect(Math.abs(assetSum)).toBeLessThan(1e-6);
        expect(Math.abs(wrapperSum)).toBeLessThan(1e-6);

        for (const p of entry.assetPostings) {
          if (p.account === 'asset:equities') equities += p.amount;
          else if (p.account === 'asset:undeployed_cash') undeployedCash += p.amount;
          else if (p.account === 'asset:cash_reserve') cashReserve += p.amount;
        }
        for (const p of entry.wrapperPostings) {
          if (p.account === 'wrapper:non_reg') nonReg += p.amount;
          else if (p.account === 'wrapper:tfsa') tfsa += p.amount;
          else if (p.account === 'wrapper:rrsp') rrsp += p.amount;
          else if (p.account === 'wrapper:cash_reserve') wrapperReserve += p.amount;
        }
      }

      const lastSnap = cohort.snapshots[cohort.snapshots.length - 1];
      expect(equities).toBeCloseTo(lastSnap.equitiesNominal, 2);
      expect(undeployedCash).toBeCloseTo(lastSnap.undeployedCashNominal, 2);
      expect(cashReserve).toBeCloseTo(lastSnap.cashReserveNominal, 2);
      expect(wrapperReserve).toBeCloseTo(lastSnap.cashReserveNominal, 2);
      expect(nonReg).toBeCloseTo(lastSnap.nonRegNominal, 2);
      expect(tfsa).toBeCloseTo(lastSnap.tfsaNominal, 2);
      expect(rrsp).toBeCloseTo(lastSnap.rrspNominal, 2);
      expect(equities + undeployedCash).toBeCloseTo(nonReg + tfsa + rrsp, 2);

      expect(projectTransactions(journal)).toEqual(cohort.transactions);
    });
  }
});
