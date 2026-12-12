import type { AccountType } from './types';

export interface PortfolioBalances {
  equities: number;
  undeployedCash: number;
}

export interface PortfolioTradeCommand {
  type: 'buy' | 'sell';
  amount: number;
  reason: string;
  detail?: string;
}

export interface AppliedPortfolioCommand {
  command: PortfolioTradeCommand;
  balances: PortfolioBalances;
  appliedAmount: number;
}

export interface CashReserveRefillCommand {
  amount: number;
  reason: 'cash_reserve_refill';
}

export interface PortfolioCashDebitCommand {
  amount: number;
  reason: 'expense_withdrawal' | 'tax_payment';
}

export interface CashReserveDebitCommand {
  amount: number;
  reason: 'expense_withdrawal' | 'tax_payment';
}

export function generateCashReserveDebitCommand(
  amount: number,
  reason: CashReserveDebitCommand['reason'],
): CashReserveDebitCommand | null {
  return Number.isFinite(amount) && amount > 0 ? { amount, reason } : null;
}

export function applyCashReserveDebitCommand(
  cashReserve: number,
  command: CashReserveDebitCommand,
): number {
  return Math.max(0, cashReserve - command.amount);
}

export function generatePortfolioCashDebitCommand(
  amount: number,
  reason: PortfolioCashDebitCommand['reason'],
): PortfolioCashDebitCommand | null {
  return Number.isFinite(amount) && amount > 0
    ? { amount, reason }
    : null;
}

export function applyPortfolioCashDebitCommand(
  balances: PortfolioBalances,
  command: PortfolioCashDebitCommand,
): PortfolioBalances {
  const applied = Math.min(Math.max(0, balances.undeployedCash), command.amount);
  return { ...balances, undeployedCash: balances.undeployedCash - applied };
}

export function generateCashReserveRefillCommand(
  amount: number,
): CashReserveRefillCommand | null {
  return Number.isFinite(amount) && amount > 0.01
    ? { amount, reason: 'cash_reserve_refill' }
    : null;
}

export function applyCashReserveRefillCommand(
  balances: PortfolioBalances & { cashReserve: number },
  command: CashReserveRefillCommand,
): PortfolioBalances & { cashReserve: number } {
  const totalInvestable = balances.equities + balances.undeployedCash;
  const amount = Math.min(command.amount, totalInvestable);
  const remainingRatio = totalInvestable > 0 ? (totalInvestable - amount) / totalInvestable : 0;
  return {
    equities: balances.equities * remainingRatio,
    undeployedCash: balances.undeployedCash * remainingRatio,
    cashReserve: balances.cashReserve + amount,
  };
}

/** Turn a strategy decision into an immutable portfolio command. */
export function generatePortfolioTradeCommand(
  command: PortfolioTradeCommand,
): PortfolioTradeCommand | null {
  if (!Number.isFinite(command.amount) || command.amount <= 0) return null;
  return { ...command, amount: command.amount };
}

/** Apply a generated buy/sell command and return the new running balances. */
export function applyPortfolioTradeCommand(
  balances: PortfolioBalances,
  command: PortfolioTradeCommand,
): AppliedPortfolioCommand {
  const available = command.type === 'buy' ? balances.undeployedCash : balances.equities;
  const appliedAmount = Math.min(Math.max(0, available), command.amount);
  const sign = command.type === 'buy' ? 1 : -1;
  return {
    command: { ...command, amount: appliedAmount },
    appliedAmount,
    balances: {
      equities: Math.max(0, balances.equities + sign * appliedAmount),
      undeployedCash: Math.max(0, balances.undeployedCash - sign * appliedAmount),
    },
  };
}

/** A command that changes an account's running balance. */
export interface AccountBalanceCommand {
  account: AccountType;
  amount: number;
  reason: 'withdrawal' | 'tax';
}

/** Generate account balance commands from a set of gross account debits. */
export function generateAccountBalanceCommands(
  debits: Array<Pick<AccountBalanceCommand, 'account' | 'amount'>>,
  reason: AccountBalanceCommand['reason'],
): AccountBalanceCommand[] {
  return debits
    .filter(({ amount }) => Number.isFinite(amount) && amount > 0)
    .map(({ account, amount }) => ({ account, amount, reason }));
}

/** Apply commands in order and return a new balance map. */
export function applyAccountBalanceCommands(
  balances: Record<AccountType, number>,
  commands: readonly AccountBalanceCommand[],
): Record<AccountType, number> {
  return commands.reduce(
    (next, command) => {
      next[command.account] = Math.max(0, next[command.account] - command.amount);
      return next;
    },
    { ...balances },
  );
}
