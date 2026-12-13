/**
 * Unit tests proving each ledger command (a) is generated from the right
 * inputs, (b) changes the balances by exactly the documented amounts, and
 * (c) reports exactly one event that matches the applied change.
 */
import { describe, expect, it } from 'vitest';
import {
  applyAnnualTaxCommand,
  applyCashReserveRefillToLedger,
  applyExpenseCommand,
  createTransactionRecorder,
  executePortfolioTrade,
  generateAnnualTaxCommand,
  generateAutoCashReserveRefillCommand,
  recordInitialTransaction,
  recordNonRegRealizedGain,
  scaleAccountBalances,
} from './accountLedger';
import type { AnnualTaxCommand, ExpenseLedgerState, LedgerEventSink } from './accountLedger';
import { calculateCanadianTax } from './canadianTax';
import type { TradeTransaction } from './types';

interface CapturedEvent {
  type: string;
  amount: number;
  reason: string;
  detail: string | undefined;
  equitiesAfter: number;
  cashAfter: number;
  extra: Parameters<LedgerEventSink>[6];
}

function captureEvents(): { events: CapturedEvent[]; sink: LedgerEventSink } {
  const events: CapturedEvent[] = [];
  return {
    events,
    sink: (type, amount, reason, detail, equitiesAfter, cashAfter, extra) => {
      events.push({ type, amount, reason, detail, equitiesAfter, cashAfter, extra });
    },
  };
}

function makeState(overrides: Partial<ExpenseLedgerState> = {}): ExpenseLedgerState {
  return {
    equities: 600,
    undeployedCash: 400,
    cashReserve: 100,
    accountBalances: { non_reg: 500, tfsa: 300, rrsp: 200 },
    nonRegAcb: 250,
    ytdTaxableIncomeReal: 0,
    ...overrides,
  };
}

const investable = (s: ExpenseLedgerState) => s.equities + s.undeployedCash;
const accountsTotal = (s: ExpenseLedgerState) =>
  s.accountBalances.non_reg + s.accountBalances.tfsa + s.accountBalances.rrsp;

describe('executePortfolioTrade', () => {
  it('applies a buy, reports the applied amount and the resulting balances', () => {
    const { events, sink } = captureEvents();
    const result = executePortfolioTrade(
      { equities: 60, undeployedCash: 40 },
      { type: 'buy', amount: 25, reason: 'DCA', detail: 'tranche 1' },
      sink,
    );
    expect(result).toEqual({ equities: 85, undeployedCash: 15 });
    expect(events).toEqual([
      { type: 'buy', amount: 25, reason: 'DCA', detail: 'tranche 1', equitiesAfter: 85, cashAfter: 15, extra: undefined },
    ]);
  });

  it('reports the clamped amount when funds are insufficient (log never overstates)', () => {
    const { events, sink } = captureEvents();
    const result = executePortfolioTrade(
      { equities: 10, undeployedCash: 5 },
      { type: 'buy', amount: 50, reason: 'Too big' },
      sink,
    );
    expect(result).toEqual({ equities: 15, undeployedCash: 0 });
    expect(events).toHaveLength(1);
    expect(events[0].amount).toBe(5);
  });

  it('applies a sell and can relabel the event type without changing the maths', () => {
    const { events, sink } = captureEvents();
    const result = executePortfolioTrade(
      { equities: 100, undeployedCash: 0 },
      { type: 'sell', amount: 30, reason: 'Sell for tax' },
      sink,
      'expense_sell',
      { remainingAccounts: undefined },
    );
    expect(result).toEqual({ equities: 70, undeployedCash: 30 });
    expect(events.map((e) => [e.type, e.amount, e.equitiesAfter, e.cashAfter])).toEqual([
      ['expense_sell', 30, 70, 30],
    ]);
  });

  it('emits nothing and leaves balances untouched for zero, negative, NaN or dust trades', () => {
    for (const amount of [0, -5, Number.NaN, 0.005]) {
      const { events, sink } = captureEvents();
      const start = { equities: 10, undeployedCash: 10 };
      const result = executePortfolioTrade(start, { type: 'sell', amount, reason: 'x' }, sink);
      expect(events).toHaveLength(0);
      if (amount === 0.005) {
        expect(result.equities).toBeCloseTo(10 - 0.005);
      } else {
        expect(result).toBe(start);
      }
    }
  });

  it('does not mutate the input balances', () => {
    const start = { equities: 10, undeployedCash: 10 };
    executePortfolioTrade(start, { type: 'sell', amount: 5, reason: 'x' });
    expect(start).toEqual({ equities: 10, undeployedCash: 10 });
  });
});

describe('scaleAccountBalances / recordNonRegRealizedGain', () => {
  it('scales every account by the same factor and never goes negative', () => {
    const input = { non_reg: 100, tfsa: 50, rrsp: 10 };
    expect(scaleAccountBalances(input, 0.5)).toEqual({ non_reg: 50, tfsa: 25, rrsp: 5 });
    expect(scaleAccountBalances(input, -1)).toEqual({ non_reg: 0, tfsa: 0, rrsp: 0 });
    expect(input).toEqual({ non_reg: 100, tfsa: 50, rrsp: 10 });
  });

  it('realizes the non-reg share of a sale at the account gain ratio and raises ACB', () => {
    // non-reg is half the portfolio; half of the $100 sale (=$50) comes from it;
    // gain ratio = 1 - 250/500 = 50% -> $25 realized, ACB 250 -> 275.
    const result = recordNonRegRealizedGain(100, { non_reg: 500, tfsa: 300, rrsp: 200 }, 250, 1000);
    expect(result.realizedGain).toBeCloseTo(25, 10);
    expect(result.nextNonRegAcb).toBeCloseTo(275, 10);
  });

  it('realizes nothing for dust sales, empty portfolios, or an empty non-reg account', () => {
    const accounts = { non_reg: 0, tfsa: 300, rrsp: 200 };
    expect(recordNonRegRealizedGain(100, accounts, 0, 500)).toEqual({ realizedGain: 0, nextNonRegAcb: 0 });
    expect(recordNonRegRealizedGain(0.005, { ...accounts, non_reg: 10 }, 5, 500).realizedGain).toBe(0);
    expect(recordNonRegRealizedGain(100, { ...accounts, non_reg: 10 }, 5, 0).realizedGain).toBe(0);
  });
});

describe('generateAutoCashReserveRefillCommand', () => {
  const params = {
    cashReserveCad: 360,
    cashReserveMode: 'dynamic_bucket' as const,
    withdrawalStrategy: 'cash_bucket' as const,
  };
  const state = { equities: 600, undeployedCash: 400, cashReserve: 100 };
  const base = { state, params, cpiFactor: 1, localDrawdown: 0 };

  it('refills by min(shortfall, target/36, 25% of investable)', () => {
    // shortfall 260, monthly step 360/36 = 10, 25% cap 250 -> 10
    expect(generateAutoCashReserveRefillCommand(base)).toEqual({ amount: 10, reason: 'cash_reserve_refill' });
    // inflation scales the target: 720/36 = 20
    expect(generateAutoCashReserveRefillCommand({ ...base, cpiFactor: 2 })).toEqual({ amount: 20, reason: 'cash_reserve_refill' });
    // shortfall is the binding limit
    expect(
      generateAutoCashReserveRefillCommand({ ...base, state: { ...state, cashReserve: 355 } })?.amount,
    ).toBeCloseTo(5, 10);
    // 25% of investable is the binding limit
    expect(
      generateAutoCashReserveRefillCommand({
        ...base,
        state: { equities: 20, undeployedCash: 20, cashReserve: 0 },
      })?.amount,
    ).toBeCloseTo(10, 10);
  });

  it('does nothing when the market is weak, the reserve is full, the mode/strategy forbids it, or it is expense-only', () => {
    expect(generateAutoCashReserveRefillCommand({ ...base, localDrawdown: -0.05 })).toBeNull();
    expect(generateAutoCashReserveRefillCommand({ ...base, localDrawdown: -0.03 })).not.toBeNull();
    expect(generateAutoCashReserveRefillCommand({ ...base, state: { ...state, cashReserve: 360 } })).toBeNull();
    expect(generateAutoCashReserveRefillCommand({ ...base, params: { ...params, cashReserveMode: 'spend_first' } })).toBeNull();
    expect(generateAutoCashReserveRefillCommand({ ...base, params: { ...params, withdrawalStrategy: 'fixed' } })).toBeNull();
    expect(generateAutoCashReserveRefillCommand({ ...base, params: { ...params, withdrawalStrategy: 'guardrails' } })).toBeNull();
    expect(generateAutoCashReserveRefillCommand({ ...base, expenseOnly: true })).toBeNull();
  });

  it('does nothing when the refill would be $1 or less, or nothing is investable', () => {
    expect(
      generateAutoCashReserveRefillCommand({ ...base, state: { equities: 2, undeployedCash: 0, cashReserve: 0 } }),
    ).toBeNull();
    expect(
      generateAutoCashReserveRefillCommand({ ...base, state: { equities: 0.5, undeployedCash: 0.4, cashReserve: 0 } }),
    ).toBeNull();
  });
});

describe('applyCashReserveRefillToLedger', () => {
  it('moves money pro rata from investments and every account into the reserve, conserving the total', () => {
    const state = makeState();
    const before = investable(state) + state.cashReserve;
    const { events, sink } = captureEvents();
    const next = applyCashReserveRefillToLedger({
      command: { amount: 100, reason: 'cash_reserve_refill' },
      state,
      cpiFactor: 1,
      onTrade: sink,
    });

    expect(next.equities).toBeCloseTo(540, 10);
    expect(next.undeployedCash).toBeCloseTo(360, 10);
    expect(next.cashReserve).toBeCloseTo(200, 10);
    expect(next.accountBalances.non_reg).toBeCloseTo(450, 10);
    expect(next.accountBalances.tfsa).toBeCloseTo(270, 10);
    expect(next.accountBalances.rrsp).toBeCloseTo(180, 10);
    expect(next.nonRegAcb).toBeCloseTo(225, 10);
    // total wealth and the bucket/account identity are preserved
    expect(investable(next) + next.cashReserve).toBeCloseTo(before, 10);
    expect(accountsTotal(next)).toBeCloseTo(investable(next), 10);
    // input untouched
    expect(state).toEqual(makeState());

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'sell', amount: 100, reason: 'Refill Cash Reserve' });
    expect(events[0].equitiesAfter).toBeCloseTo(540, 10);
    expect(events[0].cashAfter).toBeCloseTo(360, 10);
    expect(events[0].extra?.remainingAccounts).toMatchObject({
      nonRegNominal: next.accountBalances.non_reg,
      tfsaNominal: next.accountBalances.tfsa,
      rrspNominal: next.accountBalances.rrsp,
      cashReserveNominal: 200,
    });
  });

  it('reports real balances using the CPI factor', () => {
    const { events, sink } = captureEvents();
    applyCashReserveRefillToLedger({
      command: { amount: 100, reason: 'cash_reserve_refill' },
      state: makeState(),
      cpiFactor: 2,
      onTrade: sink,
    });
    expect(events[0].extra?.remainingAccounts?.cashReserveReal).toBeCloseTo(100, 10);
    expect(events[0].extra?.remainingAccounts?.nonRegReal).toBeCloseTo(225, 10);
  });
});

describe('generateAnnualTaxCommand', () => {
  const base = {
    ytdNonRegInterestNominal: 1000,
    ytdNonRegDividendsNominal: 2000,
    ytdNonRegRealizedCapGainsNominal: 4000,
    ytdTaxableIncomeReal: 30_000,
    cpiFactor: 1,
    province: 'ON' as const,
    filingStatus: 'single' as const,
  };

  it('taxes interest + dividends + 50% of capital gains, as the increment over existing income', () => {
    const command = generateAnnualTaxCommand(base)!;
    expect(command.taxableAddedReal).toBeCloseTo(5000, 10);
    const expected =
      calculateCanadianTax(35_000, 'ON', 'single') - calculateCanadianTax(30_000, 'ON', 'single');
    expect(command.taxReal).toBeCloseTo(expected, 10);
    expect(command.taxNominal).toBeCloseTo(expected, 10);
    expect(command.taxReal).toBeGreaterThan(0);
  });

  it('deflates income to real dollars and re-inflates the tax to nominal', () => {
    const command = generateAnnualTaxCommand({ ...base, cpiFactor: 2 })!;
    expect(command.interestReal).toBeCloseTo(500, 10);
    expect(command.dividendsReal).toBeCloseTo(1000, 10);
    expect(command.realizedCapGainsReal).toBeCloseTo(2000, 10);
    expect(command.taxableAddedReal).toBeCloseTo(2500, 10);
    const expected =
      calculateCanadianTax(32_500, 'ON', 'single') - calculateCanadianTax(30_000, 'ON', 'single');
    expect(command.taxReal).toBeCloseTo(expected, 10);
    expect(command.taxNominal).toBeCloseTo(expected * 2, 10);
    expect(command.interestNominal).toBe(1000);
  });

  it('returns null when there is no meaningful non-reg income', () => {
    expect(
      generateAnnualTaxCommand({
        ...base,
        ytdNonRegInterestNominal: 0,
        ytdNonRegDividendsNominal: 0,
        ytdNonRegRealizedCapGainsNominal: 0,
      }),
    ).toBeNull();
    expect(
      generateAnnualTaxCommand({
        ...base,
        ytdNonRegInterestNominal: 0.005,
        ytdNonRegDividendsNominal: 0,
        ytdNonRegRealizedCapGainsNominal: 0,
      }),
    ).toBeNull();
  });
});

describe('applyAnnualTaxCommand', () => {
  const command = (taxNominal: number, taxableAddedReal = 5000): AnnualTaxCommand => ({
    interestNominal: 1000,
    interestReal: 1000,
    dividendsNominal: 2000,
    dividendsReal: 2000,
    realizedCapGainsNominal: 4000,
    realizedCapGainsReal: 4000,
    taxableAddedReal,
    taxReal: taxNominal,
    taxNominal,
  });
  const richState = (overrides: Partial<ExpenseLedgerState> = {}) =>
    makeState({
      equities: 500_000,
      undeployedCash: 5_000,
      cashReserve: 20_000,
      accountBalances: { non_reg: 400_000, tfsa: 100_000, rrsp: 5_000 },
      nonRegAcb: 200_000,
      ytdTaxableIncomeReal: 30_000,
      ...overrides,
    });

  it('pays from non-reg cash first: no equity sale, non-reg and ACB shrink together, one tax event', () => {
    const state = richState();
    const { events, sink } = captureEvents();
    const next = applyAnnualTaxCommand({ command: command(1000), state, cpiFactor: 1, onTrade: sink });

    expect(next.undeployedCash).toBeCloseTo(4000, 10);
    expect(next.equities).toBe(500_000);
    expect(next.cashReserve).toBe(20_000);
    expect(next.accountBalances.non_reg).toBeCloseTo(399_000, 10);
    expect(next.accountBalances.tfsa).toBe(100_000);
    expect(next.nonRegAcb).toBeCloseTo(200_000 * (1 - 1000 / 400_000), 8);
    expect(next.ytdTaxableIncomeReal).toBeCloseTo(35_000, 10);
    // bucket/account identity: both fell by exactly the tax
    expect(investable(state) - investable(next)).toBeCloseTo(1000, 10);
    expect(accountsTotal(state) - accountsTotal(next)).toBeCloseTo(1000, 10);

    expect(events.map((e) => e.type)).toEqual(['tax']);
    expect(events[0]).toMatchObject({ amount: 1000, reason: 'Annual Non-Reg Tax', equitiesAfter: 500_000 });
    expect(events[0].cashAfter).toBeCloseTo(4000, 10);
    expect(events[0].extra?.taxBreakdown).toEqual({
      interestNominal: 1000,
      interestReal: 1000,
      dividendsNominal: 2000,
      dividendsReal: 2000,
      realizedCapGainsNominal: 4000,
      realizedCapGainsReal: 4000,
      taxPaidNominal: 1000,
      taxPaidReal: 1000,
    });
    expect(events[0].extra?.remainingAccounts?.nonRegNominal).toBeCloseTo(399_000, 10);
    expect(state).toEqual(richState());
  });

  it('sells non-reg equities for the shortfall: sale event shows pre-payment accounts, final cash is zero', () => {
    const state = richState({ undeployedCash: 300 });
    const { events, sink } = captureEvents();
    const next = applyAnnualTaxCommand({ command: command(1000), state, cpiFactor: 1, onTrade: sink });

    expect(next.undeployedCash).toBeCloseTo(0, 10);
    expect(next.equities).toBeCloseTo(500_000 - 700, 8);
    expect(next.accountBalances.non_reg).toBeCloseTo(399_000, 10);
    expect(investable(state) - investable(next)).toBeCloseTo(1000, 8);

    expect(events.map((e) => e.type)).toEqual(['expense_sell', 'tax']);
    expect(events[0]).toMatchObject({ amount: 700, reason: 'Sell for Annual Tax (Non-Reg)' });
    expect(events[0].equitiesAfter).toBeCloseTo(500_000 - 700, 8);
    expect(events[0].extra?.remainingAccounts?.nonRegNominal).toBe(400_000);
    expect(events[1].extra?.remainingAccounts?.nonRegNominal).toBeCloseTo(399_000, 10);
    expect(events[1].cashAfter).toBeCloseTo(0, 10);
  });

  it('covers the part of the tax that exceeds the non-reg balance from the cash reserve', () => {
    const state = richState({
      undeployedCash: 0,
      accountBalances: { non_reg: 400, tfsa: 100_000, rrsp: 5_000 },
      nonRegAcb: 200,
    });
    const { events, sink } = captureEvents();
    const next = applyAnnualTaxCommand({ command: command(1000), state, cpiFactor: 1, onTrade: sink });

    expect(next.accountBalances.non_reg).toBeCloseTo(0, 10);
    expect(next.equities).toBeCloseTo(500_000 - 400, 8);
    expect(next.cashReserve).toBeCloseTo(20_000 - 600, 10);
    expect(next.nonRegAcb).toBeCloseTo(0, 10);
    expect(events.map((e) => e.type)).toEqual(['expense_sell', 'tax']);
    expect(events[1].amount).toBe(1000);
    expect(events[1].extra?.remainingAccounts?.cashReserveNominal).toBeCloseTo(19_400, 10);
  });

  it('with no non-reg balance, only the reserve is debited and no equities are sold', () => {
    const state = richState({ accountBalances: { non_reg: 0, tfsa: 100_000, rrsp: 5_000 }, nonRegAcb: 0 });
    const { events, sink } = captureEvents();
    const next = applyAnnualTaxCommand({ command: command(1000), state, cpiFactor: 1, onTrade: sink });
    expect(next.equities).toBe(state.equities);
    expect(next.undeployedCash).toBe(state.undeployedCash);
    expect(next.cashReserve).toBeCloseTo(19_000, 10);
    expect(events.map((e) => e.type)).toEqual(['tax']);
  });

  it('never drives a balance negative when the tax exceeds everything available', () => {
    const state = makeState({
      equities: 10,
      undeployedCash: 5,
      cashReserve: 3,
      accountBalances: { non_reg: 15, tfsa: 0, rrsp: 0 },
      nonRegAcb: 15,
    });
    const next = applyAnnualTaxCommand({ command: command(1000), state, cpiFactor: 1 });
    expect(next.equities).toBeGreaterThanOrEqual(0);
    expect(next.undeployedCash).toBeGreaterThanOrEqual(0);
    expect(next.cashReserve).toBeGreaterThanOrEqual(0);
    expect(next.accountBalances.non_reg).toBeGreaterThanOrEqual(0);
  });

  it('records taxable income but moves no money and emits nothing when the tax is dust', () => {
    const state = richState();
    const { events, sink } = captureEvents();
    const next = applyAnnualTaxCommand({ command: command(0.005, 12), state, cpiFactor: 1, onTrade: sink });
    expect(events).toHaveLength(0);
    expect(next).toEqual({ ...state, ytdTaxableIncomeReal: 30_012 });
  });
});

describe('applyExpenseCommand', () => {
  const params = {
    withdrawalOrder: ['tfsa', 'rrsp', 'non_reg'] as const,
    withdrawalStrategy: 'fixed' as const,
    cashReserveMode: 'dynamic_bucket' as const,
    bucketDrawdownThreshold: -0.1,
    province: 'ON' as const,
    filingStatus: 'single' as const,
  };
  const withOrder = { ...params, withdrawalOrder: [...params.withdrawalOrder] };

  it('funds a scheduled expense from the TFSA: gross == net, equities sold pro rata, one withdrawal event', () => {
    const state = makeState({
      equities: 8000,
      undeployedCash: 2000,
      cashReserve: 0,
      accountBalances: { non_reg: 0, tfsa: 10_000, rrsp: 0 },
      nonRegAcb: 0,
    });
    const { events, sink } = captureEvents();
    const result = applyExpenseCommand({
      command: { id: 'reno', date: '2030-05-15', appliedDate: '2030-05', description: 'Renovation', amountNominal: 1000, source: 'scheduled' },
      state,
      params: withOrder,
      cpiFactor: 1,
      localDrawdown: 0,
      onTrade: sink,
    });

    expect(result.fundedNominal).toBeCloseTo(1000, 6);
    expect(result.unfundedNominal).toBe(0);
    expect(result.depleted).toBe(false);
    expect(result.state.accountBalances.tfsa).toBeCloseTo(9000, 6);
    // 80% of the gross draw comes out of equities, the rest from cash.
    expect(result.state.equities).toBeCloseTo(7200, 6);
    expect(result.state.undeployedCash).toBeCloseTo(1800, 6);
    expect(investable(state) - investable(result.state)).toBeCloseTo(1000, 6);
    expect(accountsTotal(state) - accountsTotal(result.state)).toBeCloseTo(1000, 6);

    expect(events.map((e) => e.type)).toEqual(['expense_sell', 'withdrawal']);
    expect(events[0].amount).toBeCloseTo(800, 6);
    const withdrawal = events[1];
    expect(withdrawal.amount).toBeCloseTo(1000, 6);
    expect(withdrawal.reason).toBe('Renovation');
    expect(withdrawal.extra).toMatchObject({
      commandId: 'reno',
      commandSource: 'scheduled',
      requestedNominal: 1000,
      unfundedNominal: 0,
      date: '2030-05-15',
      appliedDate: '2030-05',
    });
    expect(withdrawal.extra?.withdrawalBreakdown).toHaveLength(1);
    expect(withdrawal.extra?.withdrawalBreakdown?.[0]).toMatchObject({ account: 'tfsa' });
    expect(withdrawal.extra?.withdrawalBreakdown?.[0].grossNominal).toBeCloseTo(1000, 6);
    expect(withdrawal.equitiesAfter).toBeCloseTo(7200, 6);
    expect(withdrawal.extra?.remainingAccounts?.tfsaNominal).toBeCloseTo(9000, 6);
  });

  it('spends the reserve first in spend_first mode and leaves the accounts alone', () => {
    const state = makeState({ cashReserve: 1000 });
    const { events, sink } = captureEvents();
    const result = applyExpenseCommand({
      command: { id: 'x', description: 'Gift', amountNominal: 400, source: 'scheduled' },
      state,
      params: { ...withOrder, cashReserveMode: 'spend_first' },
      cpiFactor: 1,
      localDrawdown: 0,
      onTrade: sink,
    });
    expect(result.state.cashReserve).toBeCloseTo(600, 10);
    expect(result.state.accountBalances).toEqual(state.accountBalances);
    expect(result.state.equities).toBe(state.equities);
    expect(result.fundingSource).toBe('cash_reserve');
    expect(events.map((e) => e.type)).toEqual(['withdrawal']);
    expect(events[0].amount).toBeCloseTo(400, 10);
    expect(events[0].extra?.withdrawalBreakdown).toEqual([
      { account: 'cash_reserve', grossNominal: 400, grossReal: 400, netNominal: 400, netReal: 400 },
    ]);
  });

  it('reports the unfunded part and depletion when everything is exhausted', () => {
    const state = makeState({
      equities: 500,
      undeployedCash: 0,
      cashReserve: 0,
      accountBalances: { non_reg: 0, tfsa: 500, rrsp: 0 },
      nonRegAcb: 0,
    });
    const { events, sink } = captureEvents();
    const result = applyExpenseCommand({
      command: { id: 'big', description: 'Huge', amountNominal: 2000, source: 'scheduled' },
      state,
      params: withOrder,
      cpiFactor: 1,
      localDrawdown: 0,
      onTrade: sink,
    });
    expect(result.depleted).toBe(true);
    expect(result.fundingSource).toBe('depleted');
    expect(result.fundedNominal).toBeCloseTo(500, 6);
    expect(result.unfundedNominal).toBeCloseTo(1500, 6);
    expect(result.state.accountBalances.tfsa).toBeCloseTo(0, 6);
    expect(result.state.equities).toBeCloseTo(0, 6);
    const withdrawal = events.find((e) => e.type === 'withdrawal')!;
    expect(withdrawal.extra?.requestedNominal).toBe(2000);
    expect(withdrawal.extra?.unfundedNominal).toBeCloseTo(1500, 6);
  });

  it('still reports a scheduled command that moved no money, but not an empty recurring one', () => {
    const empty = makeState({
      equities: 0,
      undeployedCash: 0,
      cashReserve: 0,
      accountBalances: { non_reg: 0, tfsa: 0, rrsp: 0 },
      nonRegAcb: 0,
    });
    const scheduled = captureEvents();
    applyExpenseCommand({
      command: { id: 'z', description: 'Z', amountNominal: 100, source: 'scheduled' },
      state: empty, params: withOrder, cpiFactor: 1, localDrawdown: 0, onTrade: scheduled.sink,
    });
    expect(scheduled.events).toHaveLength(1);
    expect(scheduled.events[0].extra?.unfundedNominal).toBe(100);

    const recurring = captureEvents();
    applyExpenseCommand({
      command: { description: 'Expense Withdrawal', amountNominal: 100, source: 'strategy' },
      state: empty, params: withOrder, cpiFactor: 1, localDrawdown: 0, onTrade: recurring.sink,
    });
    expect(recurring.events).toHaveLength(0);
  });
});

describe('transaction recorder (the only path from applied events to the UI log)', () => {
  const clock = { date: '2030-05-15', ym: '2030-05', close: 4000, cpiFactor: 2 };

  it('records nominal and real values, market context and the strategy source', () => {
    const log: TradeTransaction[] = [];
    const record = createTransactionRecorder(log, () => clock);
    record('buy', 100, 'DCA', 'tranche', 600, 50);
    expect(log).toEqual([
      {
        type: 'buy',
        date: '2030-05-15',
        ym: '2030-05',
        amountNominal: 100,
        amountReal: 50,
        equitiesNominal: 600,
        cashNominal: 50,
        equitiesReal: 300,
        cashReal: 25,
        sp500Close: 4000,
        reason: 'DCA',
        commandSource: 'strategy',
        detail: 'tranche',
      },
    ]);
  });

  it('drops dust events but keeps waits and any identified (scheduled) command', () => {
    const log: TradeTransaction[] = [];
    const record = createTransactionRecorder(log, () => clock);
    record('buy', 0.005, 'dust', undefined, 1, 1);
    record('wait', 0, 'Wait', 'waiting', 1, 1);
    record('withdrawal', 0, 'Gift', undefined, 1, 1, { commandId: 'gift', commandSource: 'scheduled' });
    expect(log.map((t) => t.type)).toEqual(['wait', 'withdrawal']);
    expect(log[1]).toMatchObject({ commandId: 'gift', commandSource: 'scheduled' });
  });

  it('lets an event carry its own account snapshot over the default, and reads the clock lazily', () => {
    const log: TradeTransaction[] = [];
    let current = { ...clock, remainingAccounts: remaining(1) };
    const record = createTransactionRecorder(log, () => current);
    record('sell', 10, 'a', undefined, 1, 1);
    record('sell', 10, 'b', undefined, 1, 1, { remainingAccounts: remaining(2) });
    current = { ...clock, date: '2030-06-01', remainingAccounts: remaining(3) };
    record('sell', 10, 'c', undefined, 1, 1);
    expect(log.map((t) => t.remainingAccounts?.nonRegNominal)).toEqual([1, 2, 3]);
    expect(log.map((t) => t.date)).toEqual(['2030-05-15', '2030-05-15', '2030-06-01']);
  });

  it('records the initial allocation at CPI 1 without needing an event sink', () => {
    const log: TradeTransaction[] = [];
    recordInitialTransaction(
      log,
      { type: 'buy', amountNominal: 700, reason: 'Initial Lump Sum', detail: 'Current 30% → Target 100% equities' },
      { date: '2000-01', ym: '2000-01', close: 1400, remainingAccounts: remaining(5) },
      { equities: 1000, undeployedCash: 0 },
    );
    expect(log).toEqual([
      {
        type: 'buy',
        date: '2000-01',
        ym: '2000-01',
        amountNominal: 700,
        amountReal: 700,
        equitiesNominal: 1000,
        cashNominal: 0,
        equitiesReal: 1000,
        cashReal: 0,
        sp500Close: 1400,
        reason: 'Initial Lump Sum',
        detail: 'Current 30% → Target 100% equities',
        commandSource: 'strategy',
        remainingAccounts: remaining(5),
      },
    ]);
  });
});

function remaining(n: number) {
  return {
    nonRegNominal: n,
    tfsaNominal: n,
    rrspNominal: n,
    cashReserveNominal: n,
    nonRegReal: n,
    tfsaReal: n,
    rrspReal: n,
    cashReserveReal: n,
  };
}
