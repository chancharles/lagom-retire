import { describe, expect, it } from 'vitest';
import {
  applyAccountBalanceCommands,
  applyCommandsInOrder,
  applyCashReserveDebitCommand,
  applyCashReserveRefillCommand,
  applyPortfolioCashDebitCommand,
  applyPortfolioTradeCommand,
  generateAccountBalanceCommands,
  generateCashReserveDebitCommand,
  generateCashReserveRefillCommand,
  generatePortfolioCashDebitCommand,
  generatePortfolioTradeCommand,
  generateScheduledCommandsForStep,
} from './accountLedger';

describe('account balance commands', () => {
  it('generates ordered debits and applies them without mutating the prior balances', () => {
    const initial = { non_reg: 100, tfsa: 50, rrsp: 25 };
    const commands = generateAccountBalanceCommands(
      [
        { account: 'non_reg', amount: 30 },
        { account: 'tfsa', amount: 10 },
      ],
      'withdrawal',
    );

    expect(commands).toEqual([
      { account: 'non_reg', amount: 30, reason: 'withdrawal' },
      { account: 'tfsa', amount: 10, reason: 'withdrawal' },
    ]);
    expect(applyAccountBalanceCommands(initial, commands)).toEqual({
      non_reg: 70,
      tfsa: 40,
      rrsp: 25,
    });
    expect(initial).toEqual({ non_reg: 100, tfsa: 50, rrsp: 25 });
  });

  it('ignores invalid debits and clamps debits at zero', () => {
    const commands = generateAccountBalanceCommands(
      [
        { account: 'rrsp', amount: 20 },
        { account: 'tfsa', amount: -3 },
        { account: 'non_reg', amount: Number.NaN },
      ],
      'tax',
    );

    expect(
      applyAccountBalanceCommands(
        { non_reg: 10, tfsa: 10, rrsp: 15 },
        commands,
      ),
    ).toEqual({ non_reg: 10, tfsa: 10, rrsp: 0 });
  });

  it('generates and applies buys and sells as immutable portfolio commands', () => {
    const starting = { equities: 60, undeployedCash: 40 };
    const buy = generatePortfolioTradeCommand({
      type: 'buy',
      amount: 25,
      reason: 'DCA tranche',
    });
    expect(buy).not.toBeNull();
    const afterBuy = applyPortfolioTradeCommand(starting, buy!);
    expect(afterBuy.balances).toEqual({ equities: 85, undeployedCash: 15 });
    expect(afterBuy.appliedAmount).toBe(25);
    expect(starting).toEqual({ equities: 60, undeployedCash: 40 });

    const sell = generatePortfolioTradeCommand({
      type: 'sell',
      amount: 100,
      reason: 'Target rebalance',
    });
    expect(sell).not.toBeNull();
    expect(applyPortfolioTradeCommand(afterBuy.balances, sell!).balances).toEqual({
      equities: 0,
      undeployedCash: 100,
    });
  });

  it('generates a reserve refill command and applies it proportionally', () => {
    const command = generateCashReserveRefillCommand(20);
    expect(command).toEqual({ amount: 20, reason: 'cash_reserve_refill' });
    expect(
      applyCashReserveRefillCommand(
        { equities: 60, undeployedCash: 40, cashReserve: 10 },
        command!,
      ),
    ).toEqual({ equities: 48, undeployedCash: 32, cashReserve: 30 });
  });

  it('applies an expense or tax cash debit without changing equity balance', () => {
    const command = generatePortfolioCashDebitCommand(25, 'expense_withdrawal');
    expect(command).toEqual({ amount: 25, reason: 'expense_withdrawal' });
    expect(
      applyPortfolioCashDebitCommand(
        { equities: 70, undeployedCash: 20 },
        command!,
      ),
    ).toEqual({ equities: 70, undeployedCash: 0 });
  });

  it('applies reserve withdrawals and tax payments as balance commands', () => {
    const command = generateCashReserveDebitCommand(12, 'tax_payment');
    expect(command).toEqual({ amount: 12, reason: 'tax_payment' });
    expect(applyCashReserveDebitCommand(10, command!)).toBe(0);
  });

  it('selects scheduled commands by exact day or simulation month and preserves date order', () => {
    const commands = [
      { id: 'later', date: '2000-04-27', description: 'Later', amountNominal: 20 },
      { id: 'weekend', date: '2000-04-15', description: 'Weekend', amountNominal: 5 },
      { id: 'march', date: '2000-03-15', description: 'March', amountNominal: 10 },
      { id: 'earlier', date: '2000-04-03', description: 'Earlier', amountNominal: 15 },
    ];

    expect(generateScheduledCommandsForStep(commands, '2000-04-03', 'daily').map((x) => x.id)).toEqual(['earlier']);
    expect(generateScheduledCommandsForStep(commands, '2000-04-17', 'daily', undefined, '2000-04-14').map((x) => x.id)).toEqual(['weekend']);
    expect(generateScheduledCommandsForStep(commands, '2000-04', 'monthly').map((x) => x.id)).toEqual(['earlier', 'weekend', 'later']);
  });

  it('resolves fractional years from each cohort start before selecting a step', () => {
    const command = {
      id: 'event',
      yearsAfterStart: 0.5,
      description: 'Half-year event',
      amountNominal: 100,
    };
    const selected = generateScheduledCommandsForStep(
      [command], '2001-07', 'monthly', '2001-01-01',
    );
    expect(selected).toHaveLength(1);
    expect(selected[0].date).toBe('2001-07-02');
    expect(selected[0].appliedDate).toBe('2001-07');
    expect(generateScheduledCommandsForStep(
      [command], '2002-07', 'monthly', '2002-01-01',
    )).toHaveLength(1);
  });

  it('applies generated commands only after generation and keeps their order', () => {
    const generated = ['strategy command', 'scheduled expense'];
    const applied: string[] = [];
    const results = applyCommandsInOrder(generated, (command) => {
      applied.push(command);
      return `${command} applied`;
    });

    expect(applied).toEqual(generated);
    expect(results).toEqual(['strategy command applied', 'scheduled expense applied']);
  });
});
