import type {
  AccountType,
  ScheduledExpenseCommand,
  SimulationGranularity,
  SimulationParams,
} from './types';
import {
  getAccountInclusionRate,
  solveGrossWithdrawal,
} from './canadianTax';
import type {
  FundingSource,
  RemainingAccountBalances,
  TradeTransaction,
  WithdrawalAccountItem,
} from './types';

/** Select user-scheduled commands due in the current simulation step. */
export function generateScheduledCommandsForStep(
  commands: readonly ScheduledExpenseCommand[],
  stepDate: string,
  granularity: SimulationGranularity,
  simulationStartDate?: string,
  previousStepDate?: string,
): ScheduledExpenseCommand[] {
  const stepKey = granularity === 'daily' ? stepDate : stepDate.slice(0, 7);
  return commands.flatMap((command) => {
      if (command.yearsAfterStart !== undefined &&
        (!Number.isFinite(command.yearsAfterStart) || command.yearsAfterStart < 0)) return [];
      const eventDate = typeof command.yearsAfterStart === 'number' && simulationStartDate
        ? new Date(Date.parse(`${simulationStartDate}T00:00:00Z`) + command.yearsAfterStart * 365.2425 * 86_400_000)
            .toISOString().slice(0, 10)
        : command.date;
      if (!eventDate) return [];
      const dateParts = eventDate.split('-').map(Number);
      const isValidDate =
        /^\d{4}-\d{2}-\d{2}$/.test(eventDate) &&
        dateParts.length === 3 &&
        new Date(Date.UTC(dateParts[0], dateParts[1] - 1, dateParts[2]))
          .toISOString()
          .startsWith(eventDate);
      if (
        !isValidDate ||
        !command.id ||
        !command.description.trim() ||
        !Number.isFinite(command.amountNominal) ||
        command.amountNominal <= 0 ||
        (typeof command.yearsAfterStart === 'number' && command.yearsAfterStart < 0)
      ) return [];
      if (granularity === 'daily') {
        const due = previousStepDate
          ? eventDate <= stepDate && eventDate > previousStepDate
          : eventDate === stepDate;
        return due ? [{ ...command, date: eventDate, appliedDate: stepDate }] : [];
      }
      return eventDate.slice(0, 7) === stepKey
        ? [{ ...command, date: eventDate, appliedDate: stepDate }]
        : [];
    })
    .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
}

export interface PortfolioBalances {
  equities: number;
  undeployedCash: number;
}

/** Apply a generated command batch in order, returning each application result. */
export function applyCommandsInOrder<Command, Result>(
  commands: readonly Command[],
  applyCommand: (command: Command, index: number) => Result,
): Result[] {
  return commands.map(applyCommand);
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

export interface ExpenseCommand {
  id?: string;
  date?: string;
  appliedDate?: string;
  description: string;
  amountNominal: number;
  source: 'strategy' | 'scheduled';
}

export interface ExpenseLedgerState extends PortfolioBalances {
  cashReserve: number;
  accountBalances: Record<AccountType, number>;
  nonRegAcb: number;
  ytdTaxableIncomeReal: number;
}

export interface ExpenseCommandResult {
  state: ExpenseLedgerState;
  fundedNominal: number;
  unfundedNominal: number;
  grossWithdrawnNominal: number;
  fundingSource: FundingSource;
  depleted: boolean;
  withdrawalBreakdown: WithdrawalAccountItem[];
}

interface ApplyExpenseCommandInput {
  command: ExpenseCommand;
  state: ExpenseLedgerState;
  params: Pick<
    SimulationParams,
    | 'withdrawalOrder'
    | 'withdrawalStrategy'
    | 'cashReserveMode'
    | 'bucketDrawdownThreshold'
    | 'province'
    | 'filingStatus'
  >;
  cpiFactor: number;
  localDrawdown: number;
  onTrade?: (
    type: TradeTransaction['type'],
    amountNominal: number,
    reason: string,
    detail: string | undefined,
    equitiesAfterNominal: number,
    cashAfterNominal: number,
    extra?: Partial<Pick<TradeTransaction,
      | 'withdrawalBreakdown'
      | 'remainingAccounts'
      | 'commandId'
      | 'commandSource'
      | 'requestedNominal'
      | 'unfundedNominal'
      | 'date'
      | 'appliedDate'
    >>,
  ) => void;
}

function remainingBalances(
  balances: Record<AccountType, number>,
  cashReserve: number,
  cpiFactor: number,
): RemainingAccountBalances {
  return {
    nonRegNominal: balances.non_reg,
    tfsaNominal: balances.tfsa,
    rrspNominal: balances.rrsp,
    cashReserveNominal: cashReserve,
    nonRegReal: balances.non_reg / cpiFactor,
    tfsaReal: balances.tfsa / cpiFactor,
    rrspReal: balances.rrsp / cpiFactor,
    cashReserveReal: cashReserve / cpiFactor,
  };
}

function accountLabel(account: AccountType): string {
  switch (account) {
    case 'non_reg': return 'Non-Reg';
    case 'tfsa': return 'TFSA';
    case 'rrsp': return 'RRSP';
  }
}

/** Apply an expense command through the configured, tax-aware withdrawal order. */
export function applyExpenseCommand({
  command,
  state,
  params,
  cpiFactor,
  localDrawdown,
  onTrade,
}: ApplyExpenseCommandInput): ExpenseCommandResult {
  let { equities, undeployedCash, cashReserve, nonRegAcb, ytdTaxableIncomeReal } = state;
  let accountBalances = { ...state.accountBalances };
  const withdrawalBreakdown: WithdrawalAccountItem[] = [];
  const startingAmount = Math.max(0, command.amountNominal);
  const eqShare = equities + undeployedCash > 0.01
    ? equities / (equities + undeployedCash)
    : 0;
  let fundedNominal = 0;

  const drawFromInvestable = (netAmountNominal: number): number => {
    let remainingNetReal = netAmountNominal / cpiFactor;
    let totalNetDelivered = 0;
    for (const account of params.withdrawalOrder) {
      if (remainingNetReal <= 0.01 / cpiFactor) break;
      const balanceNominal = accountBalances[account];
      if (balanceNominal <= 0.01) continue;
      const balanceReal = balanceNominal / cpiFactor;
      const gainRatio = account === 'non_reg' && balanceNominal > 0.01
        ? Math.max(0, 1 - nonRegAcb / balanceNominal)
        : 0;
      const solved = solveGrossWithdrawal({
        targetNetReal: remainingNetReal,
        maxGrossReal: balanceReal,
        ytdTaxableIncomeReal,
        inclusionRate: getAccountInclusionRate(account, gainRatio),
        province: params.province,
        filingStatus: params.filingStatus,
      });
      const grossTakenNominal = Math.min(balanceNominal, solved.grossReal * cpiFactor);
      const netDeliveredNominal = solved.netReal * cpiFactor;
      if (account === 'non_reg' && balanceNominal > 0.01) {
        nonRegAcb *= Math.max(0, 1 - grossTakenNominal / balanceNominal);
      }
      ytdTaxableIncomeReal += solved.taxableAddedReal;
      totalNetDelivered += netDeliveredNominal;
      remainingNetReal = Math.max(0, remainingNetReal - solved.netReal);

      if (grossTakenNominal > 0.01) {
        const eqSold = Math.min(equities, grossTakenNominal * eqShare);
        if (eqSold > 0.01) {
          const label = accountLabel(account);
          const appliedSell = applyPortfolioTradeCommand(
            { equities, undeployedCash },
            { type: 'sell', amount: eqSold, reason: `Sell for Expense (${label})` },
          );
          equities = appliedSell.balances.equities;
          undeployedCash = appliedSell.balances.undeployedCash;
          onTrade?.(
            'expense_sell',
            appliedSell.appliedAmount,
            `Sell for Expense (${label})`,
            `Sold equities in ${label} to fund ${command.description}`,
            equities,
            undeployedCash,
            { remainingAccounts: remainingBalances(accountBalances, cashReserve, cpiFactor) },
          );
        }
        const cashDebit = generatePortfolioCashDebitCommand(grossTakenNominal, 'expense_withdrawal');
        if (cashDebit) {
          undeployedCash = applyPortfolioCashDebitCommand(
            { equities, undeployedCash },
            cashDebit,
          ).undeployedCash;
        }
        accountBalances = applyAccountBalanceCommands(
          accountBalances,
          generateAccountBalanceCommands([{ account, amount: grossTakenNominal }], 'withdrawal'),
        );
        withdrawalBreakdown.push({
          account,
          grossNominal: grossTakenNominal,
          grossReal: grossTakenNominal / cpiFactor,
          netNominal: netDeliveredNominal,
          netReal: netDeliveredNominal / cpiFactor,
        });
      }
    }
    return totalNetDelivered;
  };

  const preferCashReserve = params.cashReserveMode === 'spend_first'
    ? cashReserve > 0.01
    : (params.withdrawalStrategy === 'cash_bucket' ||
        params.withdrawalStrategy === 'cash_bucket_guardrails') &&
      cashReserve > 0.01 &&
      localDrawdown <= params.bucketDrawdownThreshold;

  if (preferCashReserve && cashReserve > 0.01) {
    const fromReserve = Math.min(cashReserve, startingAmount);
    const reserveDebit = generateCashReserveDebitCommand(fromReserve, 'expense_withdrawal');
    if (reserveDebit) cashReserve = applyCashReserveDebitCommand(cashReserve, reserveDebit);
    if (fromReserve > 0.01) {
      withdrawalBreakdown.push({
        account: 'cash_reserve',
        grossNominal: fromReserve,
        grossReal: fromReserve / cpiFactor,
        netNominal: fromReserve,
        netReal: fromReserve / cpiFactor,
      });
    }
    const fromAccounts = startingAmount - fromReserve > 0.01
      ? drawFromInvestable(startingAmount - fromReserve)
      : 0;
    fundedNominal = fromReserve + fromAccounts;
  } else {
    const fromAccounts = drawFromInvestable(startingAmount);
    const remainder = startingAmount - fromAccounts;
    fundedNominal = fromAccounts;
    if (remainder > 0.01 && cashReserve > 0.01) {
      const fromReserve = Math.min(cashReserve, remainder);
      const reserveDebit = generateCashReserveDebitCommand(fromReserve, 'expense_withdrawal');
      if (reserveDebit) cashReserve = applyCashReserveDebitCommand(cashReserve, reserveDebit);
      if (fromReserve > 0.01) {
        withdrawalBreakdown.push({
          account: 'cash_reserve',
          grossNominal: fromReserve,
          grossReal: fromReserve / cpiFactor,
          netNominal: fromReserve,
          netReal: fromReserve / cpiFactor,
        });
      }
      fundedNominal += fromReserve;
    }
  }

  const rawUnfundedNominal = Math.max(0, startingAmount - fundedNominal);
  const unfundedNominal = rawUnfundedNominal > 1 ? rawUnfundedNominal : 0;
  const fundingSource: FundingSource = unfundedNominal > 1
    ? 'depleted'
    : withdrawalBreakdown.some((item) => item.account === 'cash_reserve')
      ? withdrawalBreakdown.some((item) => item.account !== 'cash_reserve') ? 'mixed' : 'cash_reserve'
      : 'portfolio';
  const grossWithdrawnNominal = withdrawalBreakdown.reduce((sum, item) => sum + item.grossNominal, 0);
  const resultingState: ExpenseLedgerState = {
    equities,
    undeployedCash,
    cashReserve,
    accountBalances,
    nonRegAcb,
    ytdTaxableIncomeReal,
  };

  if (command.source === 'scheduled' || grossWithdrawnNominal > 0.01) {
    const detail = command.source === 'scheduled'
      ? `Requested $${startingAmount.toFixed(2)}; funded $${fundedNominal.toFixed(2)}${unfundedNominal > 0.01 ? `; $${unfundedNominal.toFixed(2)} unfunded` : ''}`
      : undefined;
    onTrade?.(
      'withdrawal',
      grossWithdrawnNominal,
      command.description,
      detail,
      equities,
      undeployedCash,
      {
        withdrawalBreakdown,
        remainingAccounts: remainingBalances(accountBalances, cashReserve, cpiFactor),
        commandId: command.id,
        commandSource: command.source,
        requestedNominal: startingAmount,
        unfundedNominal,
        ...(command.date ? { date: command.date } : {}),
        ...(command.appliedDate ? { appliedDate: command.appliedDate } : {}),
      },
    );
  }

  return {
    state: resultingState,
    fundedNominal,
    unfundedNominal,
    grossWithdrawnNominal,
    fundingSource,
    depleted: unfundedNominal > 1,
    withdrawalBreakdown,
  };
}
