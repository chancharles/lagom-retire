import type {
  AccountType,
  ScheduledExpenseCommand,
  SimulationGranularity,
  SimulationParams,
} from './types';
import {
  calculateCanadianTax,
  getAccountInclusionRate,
  solveGrossWithdrawal,
} from './canadianTax';
import {
  assertBalancedPostings,
  createDoubleEntryLedger,
  DoubleEntryLedger,
  projectTransactions,
} from './doubleEntryLedger';
import type {
  AssetAccount,
  JournalEntry,
  JournalEntryKind,
  JournalTransactionMeta,
  LedgerClock,
  Posting,
  WrapperAccount,
} from './doubleEntryLedger';
import type {
  FundingSource,
  RemainingAccountBalances,
  TradeTransaction,
  WithdrawalAccountItem,
} from './types';

export {
  assertBalancedPostings,
  createDoubleEntryLedger,
  DoubleEntryLedger,
  projectTransactions,
};
export type {
  AssetAccount,
  JournalEntry,
  JournalEntryKind,
  JournalTransactionMeta,
  LedgerClock,
  Posting,
  WrapperAccount,
};

function addMonthsIso(startDateIso: string, monthsToAdd: number): string {
  const [y, m, d] = startDateIso.split('-').map(Number);
  const totalMonths = y * 12 + (m - 1) + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = (totalMonths % 12) + 1;
  const lastDayOfMonth = new Date(Date.UTC(targetYear, targetMonth, 0)).getUTCDate();
  const clampedDay = Math.min(d, lastDayOfMonth);
  return `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parts = value.split('-').map(Number);
  if (parts.length !== 3) return false;
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]))
    .toISOString()
    .startsWith(value);
}

/** Select user-scheduled commands due in the current simulation step. */
export function generateScheduledCommandsForStep(
  commands: readonly ScheduledExpenseCommand[],
  stepDate: string,
  granularity: SimulationGranularity,
  simulationStartDate?: string,
  previousStepDate?: string,
): ScheduledExpenseCommand[] {
  const stepKey = granularity === 'daily' ? stepDate : stepDate.slice(0, 7);
  return commands
    .flatMap((command) => {
      if (!command.id || !command.description.trim()) return [];
      const hasValidReal =
        typeof command.amountReal === 'number' &&
        Number.isFinite(command.amountReal) &&
        command.amountReal > 0;
      const hasValidNominal =
        typeof command.amountNominal === 'number' &&
        Number.isFinite(command.amountNominal) &&
        command.amountNominal > 0;
      if (!hasValidReal && !hasValidNominal) return [];

      const isDueForDate = (eventDate: string): boolean => {
        if (!isValidIsoDate(eventDate)) return false;
        if (granularity === 'daily') {
          return previousStepDate
            ? eventDate <= stepDate && eventDate > previousStepDate
            : eventDate === stepDate;
        }
        return eventDate.slice(0, 7) === stepKey;
      };

      if (command.frequency === 'periodic') {
        if (!simulationStartDate || !isValidIsoDate(simulationStartDate)) return [];
        const interval = command.intervalMonths;
        const startYear = command.startYear;
        const endYear = command.endYear;
        if (
          typeof interval !== 'number' ||
          !Number.isInteger(interval) ||
          interval < 1 ||
          typeof startYear !== 'number' ||
          !Number.isFinite(startYear) ||
          startYear < 1 ||
          typeof endYear !== 'number' ||
          !Number.isFinite(endYear) ||
          endYear < startYear
        ) {
          return [];
        }

        const startMonthOffset = Math.round((startYear - 1) * 12) + 1;
        const endMonthOffset = Math.round(endYear * 12);
        const due: ScheduledExpenseCommand[] = [];
        for (let m = startMonthOffset; m <= endMonthOffset; m += interval) {
          const eventDate = addMonthsIso(simulationStartDate, m);
          if (isDueForDate(eventDate)) {
            due.push({ ...command, date: eventDate, appliedDate: stepDate });
          }
        }
        return due;
      }

      if (
        command.yearsAfterStart !== undefined &&
        (!Number.isFinite(command.yearsAfterStart) || command.yearsAfterStart < 0)
      ) {
        return [];
      }
      const eventDate =
        typeof command.yearsAfterStart === 'number' && simulationStartDate
          ? new Date(
              Date.parse(`${simulationStartDate}T00:00:00Z`) +
                command.yearsAfterStart * 365.2425 * 86_400_000,
            )
              .toISOString()
              .slice(0, 10)
          : command.date;
      if (!eventDate || !isDueForDate(eventDate)) return [];
      return [{ ...command, date: eventDate, appliedDate: stepDate }];
    })
    .sort((a, b) => (a.date ?? '').localeCompare(b.date ?? ''));
}

/**
 * Every applied command reports exactly one event through this sink. The
 * transaction log shown in the UI is built from these events and nothing else.
 */
export type LedgerEventSink = (
  type: TradeTransaction['type'],
  amountNominal: number,
  reason: string,
  detail: string | undefined,
  equitiesAfterNominal: number,
  cashAfterNominal: number,
  extra?: LedgerEventExtra,
) => void;

export type LedgerEventExtra = Partial<Pick<
  TradeTransaction,
  | 'withdrawalBreakdown'
  | 'remainingAccounts'
  | 'taxBreakdown'
  | 'date'
  | 'appliedDate'
  | 'commandId'
  | 'commandSource'
  | 'requestedNominal'
  | 'unfundedNominal'
>>;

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
  onTrade?: LedgerEventSink;
}

export function remainingBalances(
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


// ---------------------------------------------------------------------------
// Portfolio trades (buy / sell) with event emission
// ---------------------------------------------------------------------------

/**
 * Generate, apply and report one buy/sell command. This is the only place a
 * strategy trade changes `equities` / `undeployedCash`, and the reported event
 * carries the amount that was actually applied.
 */
export function executePortfolioTrade(
  balances: PortfolioBalances,
  command: PortfolioTradeCommand,
  onTrade?: LedgerEventSink,
  recordType?: TradeTransaction['type'],
  extra?: LedgerEventExtra,
): PortfolioBalances {
  const generated = generatePortfolioTradeCommand(command);
  if (!generated) return balances;
  const applied = applyPortfolioTradeCommand(balances, generated);
  if (applied.appliedAmount > 0.01) {
    onTrade?.(
      recordType ?? applied.command.type,
      applied.appliedAmount,
      applied.command.reason,
      applied.command.detail,
      applied.balances.equities,
      applied.balances.undeployedCash,
      extra,
    );
  }
  return applied.balances;
}

export function scaleAccountBalances(
  balances: Record<AccountType, number>,
  factor: number,
): Record<AccountType, number> {
  return {
    non_reg: Math.max(0, balances.non_reg * factor),
    tfsa: Math.max(0, balances.tfsa * factor),
    rrsp: Math.max(0, balances.rrsp * factor),
  };
}

/** Capital gain realized in the non-registered account by selling equities. */
export function recordNonRegRealizedGain(
  eqSoldNominal: number,
  accountBalances: Record<AccountType, number>,
  nonRegAcb: number,
  totalInvestable: number,
): { realizedGain: number; nextNonRegAcb: number } {
  if (eqSoldNominal <= 0.01 || totalInvestable <= 0.01 || accountBalances.non_reg <= 0.01) {
    return { realizedGain: 0, nextNonRegAcb: nonRegAcb };
  }
  const nonRegShare = Math.min(1, accountBalances.non_reg / totalInvestable);
  const nonRegSold = nonRegShare * eqSoldNominal;
  const gainRatio = Math.max(0, 1 - nonRegAcb / accountBalances.non_reg);
  const realizedGain = nonRegSold * gainRatio;
  const nextNonRegAcb = Math.min(accountBalances.non_reg, nonRegAcb + realizedGain);
  return { realizedGain, nextNonRegAcb };
}

// ---------------------------------------------------------------------------
// Automatic cash-reserve refill
// ---------------------------------------------------------------------------

/** Strategy decision: should the reserve be topped up this step, and by how much? */
export function generateAutoCashReserveRefillCommand(input: {
  state: Pick<ExpenseLedgerState, 'equities' | 'undeployedCash' | 'cashReserve'>;
  params: Pick<SimulationParams, 'cashReserveCad' | 'cashReserveMode' | 'withdrawalStrategy'>;
  cpiFactor: number;
  localDrawdown: number;
  expenseOnly?: boolean;
}): CashReserveRefillCommand | null {
  const { state, params, cpiFactor, localDrawdown } = input;
  const targetCashNominal = params.cashReserveCad * cpiFactor;
  const shouldAutoRefill =
    !input.expenseOnly &&
    params.cashReserveMode === 'dynamic_bucket' &&
    (params.withdrawalStrategy === 'cash_bucket' ||
      params.withdrawalStrategy === 'cash_bucket_guardrails') &&
    localDrawdown >= -0.03 &&
    state.cashReserve < targetCashNominal;
  const available = state.equities + state.undeployedCash;
  if (!shouldAutoRefill || available <= 1) return null;

  const shortfall = Math.max(0, targetCashNominal - state.cashReserve);
  const maxRefillStep = Math.min(shortfall, targetCashNominal * (1 / 36));
  const refillAmount = Math.min(maxRefillStep, available * 0.25);
  const command = generateCashReserveRefillCommand(refillAmount);
  return command && refillAmount > 1 ? command : null;
}

/**
 * Move investments into the cash reserve. Investable balances, per-account
 * balances and the non-reg ACB all shrink pro rata; the reserve grows.
 */
export function applyCashReserveRefillToLedger(input: {
  command: CashReserveRefillCommand;
  state: ExpenseLedgerState;
  cpiFactor: number;
  onTrade?: LedgerEventSink;
}): ExpenseLedgerState {
  const { command, state, cpiFactor, onTrade } = input;
  const available = state.equities + state.undeployedCash;
  const afterRefill = applyCashReserveRefillCommand(
    { equities: state.equities, undeployedCash: state.undeployedCash, cashReserve: state.cashReserve },
    command,
  );
  const ratio = available > 0 ? command.amount / available : 0;
  const refillScale = Math.max(0, 1 - ratio);
  const accountBalances = scaleAccountBalances(state.accountBalances, refillScale);
  onTrade?.(
    'sell',
    command.amount,
    'Refill Cash Reserve',
    'Market recovered: moved investments into the cash reserve',
    afterRefill.equities,
    afterRefill.undeployedCash,
    { remainingAccounts: remainingBalances(accountBalances, afterRefill.cashReserve, cpiFactor) },
  );
  return {
    ...state,
    equities: afterRefill.equities,
    undeployedCash: afterRefill.undeployedCash,
    cashReserve: afterRefill.cashReserve,
    accountBalances,
    nonRegAcb: state.nonRegAcb * refillScale,
  };
}

// ---------------------------------------------------------------------------
// Annual non-registered tax settlement
// ---------------------------------------------------------------------------

export interface AnnualTaxCommand {
  interestNominal: number;
  interestReal: number;
  dividendsNominal: number;
  dividendsReal: number;
  realizedCapGainsNominal: number;
  realizedCapGainsReal: number;
  /** Taxable income added this year (50% inclusion on capital gains). */
  taxableAddedReal: number;
  taxReal: number;
  taxNominal: number;
}

/** Tax decision: compute this year's incremental tax on non-reg investment income. */
export function generateAnnualTaxCommand(input: {
  ytdNonRegInterestNominal: number;
  ytdNonRegDividendsNominal: number;
  ytdNonRegRealizedCapGainsNominal: number;
  ytdTaxableIncomeReal: number;
  cpiFactor: number;
  province: SimulationParams['province'];
  filingStatus: SimulationParams['filingStatus'];
}): AnnualTaxCommand | null {
  const { cpiFactor } = input;
  const interestReal = input.ytdNonRegInterestNominal / cpiFactor;
  const dividendsReal = input.ytdNonRegDividendsNominal / cpiFactor;
  const capGainsReal = input.ytdNonRegRealizedCapGainsNominal / cpiFactor;
  const taxableAddedReal = interestReal + dividendsReal + capGainsReal * 0.5;
  if (taxableAddedReal <= 0.01) return null;

  const taxBeforeReal = calculateCanadianTax(
    input.ytdTaxableIncomeReal,
    input.province,
    input.filingStatus,
  );
  const taxAfterReal = calculateCanadianTax(
    input.ytdTaxableIncomeReal + taxableAddedReal,
    input.province,
    input.filingStatus,
  );
  const taxReal = Math.max(0, taxAfterReal - taxBeforeReal);
  return {
    interestNominal: input.ytdNonRegInterestNominal,
    interestReal,
    dividendsNominal: input.ytdNonRegDividendsNominal,
    dividendsReal,
    realizedCapGainsNominal: input.ytdNonRegRealizedCapGainsNominal,
    realizedCapGainsReal: capGainsReal,
    taxableAddedReal,
    taxReal,
    taxNominal: taxReal * cpiFactor,
  };
}

/**
 * Pay the tax: first from non-reg cash, then by selling non-reg equities, then
 * (for any remainder) from the cash reserve. The non-reg account balance falls
 * by the amount paid out of it and ACB shrinks proportionally.
 */
export function applyAnnualTaxCommand(input: {
  command: AnnualTaxCommand;
  state: ExpenseLedgerState;
  cpiFactor: number;
  onTrade?: LedgerEventSink;
}): ExpenseLedgerState {
  const { command, state, cpiFactor, onTrade } = input;
  let { equities, undeployedCash, cashReserve, nonRegAcb } = state;
  let accountBalances = { ...state.accountBalances };
  const ytdTaxableIncomeReal = state.ytdTaxableIncomeReal + command.taxableAddedReal;
  const annualTaxNominal = command.taxNominal;

  if (annualTaxNominal > 0.01) {
    const fromNonReg = Math.min(accountBalances.non_reg, annualTaxNominal);
    if (fromNonReg > 0.01) {
      const prevNonReg = accountBalances.non_reg;
      nonRegAcb *= Math.max(0, 1 - fromNonReg / prevNonReg);

      const cashUsed = Math.min(undeployedCash, fromNonReg);
      const taxCashDebit = generatePortfolioCashDebitCommand(cashUsed, 'tax_payment');
      if (taxCashDebit) {
        undeployedCash = applyPortfolioCashDebitCommand(
          { equities, undeployedCash },
          taxCashDebit,
        ).undeployedCash;
      }
      const eqShortfall = fromNonReg - cashUsed;
      if (eqShortfall > 0.01) {
        const eqSold = Math.min(equities, eqShortfall);
        const next = executePortfolioTrade(
          { equities, undeployedCash },
          {
            type: 'sell',
            amount: eqSold,
            reason: 'Sell for Annual Tax (Non-Reg)',
            detail: 'Sold Non-Reg equities to pay annual tax on interest, dividends & cap gains',
          },
          onTrade,
          'expense_sell',
          { remainingAccounts: remainingBalances(accountBalances, cashReserve, cpiFactor) },
        );
        equities = next.equities;
        // The sale proceeds were immediately consumed by the tax payment.
        undeployedCash = Math.max(0, next.undeployedCash - eqSold);
      }
    }
    const remTax = annualTaxNominal - fromNonReg;
    if (remTax > 0.01 && cashReserve > 0.01) {
      const fromReserve = Math.min(cashReserve, remTax);
      const reserveDebit = generateCashReserveDebitCommand(fromReserve, 'tax_payment');
      if (reserveDebit) {
        cashReserve = applyCashReserveDebitCommand(cashReserve, reserveDebit);
      }
    }

    accountBalances = applyAccountBalanceCommands(
      accountBalances,
      generateAccountBalanceCommands([{ account: 'non_reg', amount: fromNonReg }], 'tax'),
    );

    onTrade?.(
      'tax',
      annualTaxNominal,
      'Annual Non-Reg Tax',
      undefined,
      equities,
      undeployedCash,
      {
        taxBreakdown: {
          interestNominal: command.interestNominal,
          interestReal: command.interestReal,
          dividendsNominal: command.dividendsNominal,
          dividendsReal: command.dividendsReal,
          realizedCapGainsNominal: command.realizedCapGainsNominal,
          realizedCapGainsReal: command.realizedCapGainsReal,
          taxPaidNominal: annualTaxNominal,
          taxPaidReal: command.taxReal,
        },
        remainingAccounts: remainingBalances(accountBalances, cashReserve, cpiFactor),
      },
    );
  }

  return {
    ...state,
    equities,
    undeployedCash,
    cashReserve,
    accountBalances,
    nonRegAcb,
    ytdTaxableIncomeReal,
  };
}

// ---------------------------------------------------------------------------
// Transaction log: the single place applied events become TradeTransactions
// ---------------------------------------------------------------------------

/** Where/when an event happened; evaluated lazily when each event is reported. */
export interface TransactionClock {
  date: string;
  ym: string;
  close: number;
  cpiFactor: number;
  /** Default account snapshot; events may override it with their own. */
  remainingAccounts?: RemainingAccountBalances;
}

/**
 * Build the sink that turns reported ledger events into `TradeTransaction`s.
 * Monthly and daily simulation both use this, so the log format cannot drift.
 */
export function createTransactionRecorder(
  transactions: TradeTransaction[],
  getClock: () => TransactionClock,
): LedgerEventSink {
  return (type, amountNominal, reason, detail, equitiesAfter, cashAfter, extra) => {
    if (type !== 'wait' && amountNominal <= 0.01 && !extra?.commandId) return;
    const clock = getClock();
    transactions.push({
      type,
      date: clock.date,
      ym: clock.ym,
      amountNominal,
      amountReal: amountNominal / clock.cpiFactor,
      equitiesNominal: equitiesAfter,
      cashNominal: cashAfter,
      equitiesReal: equitiesAfter / clock.cpiFactor,
      cashReal: cashAfter / clock.cpiFactor,
      sp500Close: clock.close,
      reason,
      commandSource: 'strategy',
      ...(clock.remainingAccounts ? { remainingAccounts: clock.remainingAccounts } : {}),
      ...(detail ? { detail } : {}),
      ...(extra ?? {}),
    });
  };
}

/** Record the day-one allocation trade (before any simulated time has passed). */
export function recordInitialTransaction(
  transactions: TradeTransaction[],
  trade: { type: TradeTransaction['type']; amountNominal: number; reason: string; detail: string },
  clock: Omit<TransactionClock, 'cpiFactor'>,
  state: { equities: number; undeployedCash: number },
): void {
  transactions.push({
    type: trade.type,
    date: clock.date,
    ym: clock.ym,
    amountNominal: trade.amountNominal,
    amountReal: trade.amountNominal,
    equitiesNominal: state.equities,
    cashNominal: state.undeployedCash,
    equitiesReal: state.equities,
    cashReal: state.undeployedCash,
    sp500Close: clock.close,
    reason: trade.reason,
    detail: trade.detail,
    commandSource: 'strategy',
    ...(clock.remainingAccounts ? { remainingAccounts: clock.remainingAccounts } : {}),
  });
}


// ---------------------------------------------------------------------------
// Double-entry ledger command executors (single source of truth)
// ---------------------------------------------------------------------------

export interface IncomeAccumulator {
  dividendsTotal: number;
  dividendsNonReg: number;
  interest: number;
}

export function createIncomeAccumulator(): IncomeAccumulator {
  return { dividendsTotal: 0, dividendsNonReg: 0, interest: 0 };
}

export interface MarketReturnCommand {
  equityReturn: number;
  cashReturn: number;
  blendedDivRate: number;
}

/**
 * Apply monthly or daily market returns, dividend accrual, and cash interest
 * through a balanced double-entry journal entry.
 */
export function applyMarketReturnToLedger(
  ledger: DoubleEntryLedger,
  command: MarketReturnCommand,
  clock: LedgerClock,
  income?: IncomeAccumulator,
): void {
  const prevEquities = ledger.equities;
  const prevUndeployedCash = ledger.undeployedCash;
  const prevCashReserve = ledger.cashReserve;
  const prevInvestable = prevEquities + prevUndeployedCash;
  const accountsBefore = ledger.accountBalances;

  const nonRegShareBefore =
    prevInvestable > 0.01 ? Math.min(1, accountsBefore.non_reg / prevInvestable) : 0;
  const nonRegDivEarned = nonRegShareBefore * (prevEquities * command.blendedDivRate);
  const nonRegCashInterestEarned =
    nonRegShareBefore * (prevUndeployedCash * command.cashReturn) +
    prevCashReserve * command.cashReturn;
  const nonRegInvestableInterest =
    nonRegShareBefore * (prevUndeployedCash * command.cashReturn);

  if (income) {
    income.dividendsTotal += prevEquities * command.blendedDivRate;
    income.dividendsNonReg += nonRegDivEarned;
    income.interest += (prevUndeployedCash + prevCashReserve) * command.cashReturn;
  }

  const nextEquities = Math.max(0, prevEquities * (1 + command.equityReturn));
  const nextUndeployedCash = Math.max(0, prevUndeployedCash * (1 + command.cashReturn));
  const nextCashReserve = Math.max(0, prevCashReserve * (1 + command.cashReturn));

  const eqDelta = nextEquities - prevEquities;
  const cashDelta = nextUndeployedCash - prevUndeployedCash;
  const reserveDelta = nextCashReserve - prevCashReserve;

  const nextInvestable = nextEquities + nextUndeployedCash;
  const factor = prevInvestable > 0 ? nextInvestable / prevInvestable : 1;

  const nonRegDelta =
    prevInvestable > 0
      ? Math.max(0, accountsBefore.non_reg * factor) - accountsBefore.non_reg
      : 0;
  const tfsaDelta =
    prevInvestable > 0
      ? Math.max(0, accountsBefore.tfsa * factor) - accountsBefore.tfsa
      : 0;
  const rrspDelta =
    prevInvestable > 0
      ? Math.max(0, accountsBefore.rrsp * factor) - accountsBefore.rrsp
      : 0;

  const nextNonRegAcb =
    prevInvestable > 0
      ? Math.min(
          accountsBefore.non_reg + nonRegDelta,
          ledger.nonRegAcb + nonRegDivEarned + nonRegInvestableInterest,
        )
      : ledger.nonRegAcb;

  ledger.postEntry({
    kind: 'market_return',
    clock,
    assetPostings: [
      { account: 'asset:equities', amount: eqDelta },
      { account: 'asset:undeployed_cash', amount: cashDelta },
      { account: 'asset:cash_reserve', amount: reserveDelta },
      { account: 'income:market_return', amount: -eqDelta },
      { account: 'income:cash_interest', amount: -(cashDelta + reserveDelta) },
    ],
    wrapperPostings: [
      { account: 'wrapper:non_reg', amount: nonRegDelta },
      { account: 'wrapper:tfsa', amount: tfsaDelta },
      { account: 'wrapper:rrsp', amount: rrspDelta },
      { account: 'wrapper:cash_reserve', amount: reserveDelta },
      { account: 'income:market_return', amount: -(nonRegDelta + tfsaDelta + rrspDelta) },
      { account: 'income:cash_interest', amount: -reserveDelta },
    ],
    nonRegAcb: nextNonRegAcb,
    ytdNonRegDividendsNominal: ledger.ytdNonRegDividendsNominal + nonRegDivEarned,
    ytdNonRegInterestNominal: ledger.ytdNonRegInterestNominal + nonRegCashInterestEarned,
  });
}

/**
 * Execute a portfolio buy/sell command on the double-entry ledger, optionally
 * realizing non-registered capital gains on sales and projecting a UI event.
 */
export function executeTradeOnLedger(
  ledger: DoubleEntryLedger,
  command: PortfolioTradeCommand,
  clock: LedgerClock,
  options?: { recordType?: TradeTransaction['type']; realizeNonRegGain?: boolean },
): number {
  const generated = generatePortfolioTradeCommand(command);
  if (!generated) return 0;

  const available = generated.type === 'buy' ? ledger.undeployedCash : ledger.equities;
  const appliedAmount = Math.min(Math.max(0, available), generated.amount);
  if (appliedAmount <= 0) return 0;

  const sign = generated.type === 'buy' ? 1 : -1;
  let nextNonRegAcb: number | undefined;
  let nextCapGains: number | undefined;

  if (generated.type === 'sell' && options?.realizeNonRegGain && appliedAmount > 0.01) {
    const gainInfo = recordNonRegRealizedGain(
      appliedAmount,
      ledger.accountBalances,
      ledger.nonRegAcb,
      ledger.totalInvestable,
    );
    nextNonRegAcb = gainInfo.nextNonRegAcb;
    nextCapGains = ledger.ytdNonRegRealizedCapGainsNominal + gainInfo.realizedGain;
  }

  const txType = options?.recordType ?? generated.type;
  const kind: JournalEntryKind = txType === 'expense_sell' ? 'expense_sell' : generated.type;

  ledger.postEntry({
    kind,
    clock,
    assetPostings: [
      { account: 'asset:equities', amount: sign * appliedAmount },
      { account: 'asset:undeployed_cash', amount: -sign * appliedAmount },
    ],
    wrapperPostings: [],
    ...(nextNonRegAcb !== undefined ? { nonRegAcb: nextNonRegAcb } : {}),
    ...(nextCapGains !== undefined ? { ytdNonRegRealizedCapGainsNominal: nextCapGains } : {}),
    ...(appliedAmount > 0.01
      ? {
          transaction: {
            type: txType,
            amountNominal: appliedAmount,
            reason: generated.reason,
            ...(generated.detail ? { detail: generated.detail } : {}),
          },
        }
      : {}),
  });

  return appliedAmount;
}

/**
 * Apply a recurring or scheduled expense command through the configured,
 * tax-aware withdrawal order on the DoubleEntryLedger.
 */
export function applyExpenseOnLedger(input: {
  ledger: DoubleEntryLedger;
  command: ExpenseCommand;
  params: Pick<
    SimulationParams,
    | 'withdrawalOrder'
    | 'withdrawalStrategy'
    | 'cashReserveMode'
    | 'bucketDrawdownThreshold'
    | 'province'
    | 'filingStatus'
  >;
  clock: LedgerClock;
  localDrawdown: number;
}): Omit<ExpenseCommandResult, 'state'> {
  const { ledger, command, params, clock, localDrawdown } = input;
  const startingAmount = Math.max(0, command.amountNominal);
  const accountBalances = ledger.accountBalances;
  let runningNonRegAcb = ledger.nonRegAcb;
  let runningYtdTaxableIncomeReal = ledger.ytdTaxableIncomeReal;
  let runningCashReserve = ledger.cashReserve;
  let runningUndeployedCash = ledger.undeployedCash;

  const eqShare =
    ledger.totalInvestable > 0.01 ? ledger.equities / ledger.totalInvestable : 0;

  const withdrawalBreakdown: WithdrawalAccountItem[] = [];
  const accountGrossDraws: Record<AccountType, number> = {
    non_reg: 0,
    tfsa: 0,
    rrsp: 0,
  };
  let totalCashDebitedFromInvestable = 0;
  let fromReserveTotal = 0;
  let fundedNominal = 0;

  const drawFromInvestable = (netAmountNominal: number): number => {
    let remainingNetReal = netAmountNominal / clock.cpiFactor;
    let totalNetDelivered = 0;

    for (const account of params.withdrawalOrder) {
      if (remainingNetReal <= 0.01 / clock.cpiFactor) break;
      const balanceNominal = accountBalances[account] - accountGrossDraws[account];
      if (balanceNominal <= 0.01) continue;

      const balanceReal = balanceNominal / clock.cpiFactor;
      const gainRatio =
        account === 'non_reg' && balanceNominal > 0.01
          ? Math.max(0, 1 - runningNonRegAcb / balanceNominal)
          : 0;
      const solved = solveGrossWithdrawal({
        targetNetReal: remainingNetReal,
        maxGrossReal: balanceReal,
        ytdTaxableIncomeReal: runningYtdTaxableIncomeReal,
        inclusionRate: getAccountInclusionRate(account, gainRatio),
        province: params.province,
        filingStatus: params.filingStatus,
      });

      const grossTakenNominal = Math.min(balanceNominal, solved.grossReal * clock.cpiFactor);
      const netDeliveredNominal = solved.netReal * clock.cpiFactor;
      if (account === 'non_reg' && balanceNominal > 0.01) {
        runningNonRegAcb *= Math.max(0, 1 - grossTakenNominal / balanceNominal);
      }
      runningYtdTaxableIncomeReal += solved.taxableAddedReal;
      totalNetDelivered += netDeliveredNominal;
      remainingNetReal = Math.max(0, remainingNetReal - solved.netReal);

      if (grossTakenNominal > 0.01) {
        const eqSold = Math.min(ledger.equities, grossTakenNominal * eqShare);
        if (eqSold > 0.01) {
          const label = accountLabel(account);
          const appliedSell = executeTradeOnLedger(
            ledger,
            {
              type: 'sell',
              amount: eqSold,
              reason: `Sell for Expense (${label})`,
              detail: `Sold equities in ${label} to fund ${command.description}`,
            },
            clock,
            { recordType: 'expense_sell' },
          );
          runningUndeployedCash += appliedSell;
        }

        const cashDebited = Math.min(Math.max(0, runningUndeployedCash), grossTakenNominal);
        runningUndeployedCash -= cashDebited;
        totalCashDebitedFromInvestable += cashDebited;
        accountGrossDraws[account] += grossTakenNominal;

        withdrawalBreakdown.push({
          account,
          grossNominal: grossTakenNominal,
          grossReal: grossTakenNominal / clock.cpiFactor,
          netNominal: netDeliveredNominal,
          netReal: netDeliveredNominal / clock.cpiFactor,
        });
      }
    }

    return totalNetDelivered;
  };

  const preferCashReserve =
    params.cashReserveMode === 'spend_first'
      ? runningCashReserve > 0.01
      : (params.withdrawalStrategy === 'cash_bucket' ||
          params.withdrawalStrategy === 'cash_bucket_guardrails') &&
        runningCashReserve > 0.01 &&
        localDrawdown <= params.bucketDrawdownThreshold;

  if (preferCashReserve && runningCashReserve > 0.01) {
    const fromReserve = Math.min(runningCashReserve, startingAmount);
    runningCashReserve = Math.max(0, runningCashReserve - fromReserve);
    fromReserveTotal += fromReserve;
    if (fromReserve > 0.01) {
      withdrawalBreakdown.push({
        account: 'cash_reserve',
        grossNominal: fromReserve,
        grossReal: fromReserve / clock.cpiFactor,
        netNominal: fromReserve,
        netReal: fromReserve / clock.cpiFactor,
      });
    }
    const fromAccounts =
      startingAmount - fromReserve > 0.01
        ? drawFromInvestable(startingAmount - fromReserve)
        : 0;
    fundedNominal = fromReserve + fromAccounts;
  } else {
    const fromAccounts = drawFromInvestable(startingAmount);
    const remainder = startingAmount - fromAccounts;
    fundedNominal = fromAccounts;
    if (remainder > 0.01 && runningCashReserve > 0.01) {
      const fromReserve = Math.min(runningCashReserve, remainder);
      runningCashReserve = Math.max(0, runningCashReserve - fromReserve);
      fromReserveTotal += fromReserve;
      if (fromReserve > 0.01) {
        withdrawalBreakdown.push({
          account: 'cash_reserve',
          grossNominal: fromReserve,
          grossReal: fromReserve / clock.cpiFactor,
          netNominal: fromReserve,
          netReal: fromReserve / clock.cpiFactor,
        });
      }
      fundedNominal += fromReserve;
    }
  }

  const rawUnfundedNominal = Math.max(0, startingAmount - fundedNominal);
  const unfundedNominal = rawUnfundedNominal > 1 ? rawUnfundedNominal : 0;
  const fundingSource: FundingSource =
    unfundedNominal > 1
      ? 'depleted'
      : withdrawalBreakdown.some((item) => item.account === 'cash_reserve')
        ? withdrawalBreakdown.some((item) => item.account !== 'cash_reserve')
          ? 'mixed'
          : 'cash_reserve'
        : 'portfolio';
  const grossWithdrawnNominal = withdrawalBreakdown.reduce(
    (sum, item) => sum + item.grossNominal,
    0,
  );

  const assetOutflow = totalCashDebitedFromInvestable + fromReserveTotal;
  const assetSpending = Math.min(assetOutflow, fundedNominal);
  const assetWithholding = assetOutflow - assetSpending;

  const wrapperOutflow =
    accountGrossDraws.non_reg +
    accountGrossDraws.tfsa +
    accountGrossDraws.rrsp +
    fromReserveTotal;
  const wrapperSpending = Math.min(wrapperOutflow, fundedNominal);
  const wrapperWithholding = wrapperOutflow - wrapperSpending;

  const emitTransaction = command.source === 'scheduled' || grossWithdrawnNominal > 0.01;
  const detail =
    command.source === 'scheduled'
      ? `Requested $${startingAmount.toFixed(2)}; funded $${fundedNominal.toFixed(2)}${unfundedNominal > 0.01 ? `; $${unfundedNominal.toFixed(2)} unfunded` : ''}`
      : undefined;

  if (
    emitTransaction ||
    assetOutflow > 0 ||
    wrapperOutflow > 0 ||
    runningYtdTaxableIncomeReal !== ledger.ytdTaxableIncomeReal ||
    runningNonRegAcb !== ledger.nonRegAcb
  ) {
    ledger.postEntry({
      kind: 'withdrawal',
      clock,
      assetPostings: [
        { account: 'asset:undeployed_cash', amount: -totalCashDebitedFromInvestable },
        { account: 'asset:cash_reserve', amount: -fromReserveTotal },
        { account: 'expense:spending', amount: assetSpending },
        { account: 'expense:withholding_tax', amount: assetWithholding },
      ],
      wrapperPostings: [
        { account: 'wrapper:non_reg', amount: -accountGrossDraws.non_reg },
        { account: 'wrapper:tfsa', amount: -accountGrossDraws.tfsa },
        { account: 'wrapper:rrsp', amount: -accountGrossDraws.rrsp },
        { account: 'wrapper:cash_reserve', amount: -fromReserveTotal },
        { account: 'expense:spending', amount: wrapperSpending },
        { account: 'expense:withholding_tax', amount: wrapperWithholding },
      ],
      nonRegAcb: runningNonRegAcb,
      ytdTaxableIncomeReal: runningYtdTaxableIncomeReal,
      ...(emitTransaction
        ? {
            transaction: {
              type: 'withdrawal',
              amountNominal: grossWithdrawnNominal,
              reason: command.description,
              ...(detail ? { detail } : {}),
              withdrawalBreakdown,
              ...(command.id ? { commandId: command.id } : {}),
              commandSource: command.source,
              requestedNominal: startingAmount,
              unfundedNominal,
              ...(command.date ? { dateOverride: command.date } : {}),
              ...(command.appliedDate ? { appliedDate: command.appliedDate } : {}),
            },
          }
        : {}),
    });
  }

  return {
    fundedNominal,
    unfundedNominal,
    grossWithdrawnNominal,
    fundingSource,
    depleted: unfundedNominal > 1,
    withdrawalBreakdown,
  };
}

/**
 * Apply a scheduled taxable or non-taxable income event on the DoubleEntryLedger,
 * inflating today's-dollar amounts by `clock.cpiFactor`, deducting marginal Canadian
 * tax for taxable income, and depositing net proceeds into Non-Reg cash.
 */
export function applyScheduledIncomeOnLedger(input: {
  ledger: DoubleEntryLedger;
  command: ScheduledExpenseCommand;
  params: SimulationParams;
  clock: LedgerClock;
}): void {
  const { ledger, command, params, clock } = input;
  const grossNominal =
    command.amountReal !== undefined
      ? command.amountReal * clock.cpiFactor
      : (command.amountNominal ?? 0);
  if (!Number.isFinite(grossNominal) || grossNominal <= 0) return;

  const isTaxable = command.kind === 'taxable_income';
  let taxNominal = 0;
  let nextYtdTaxableIncomeReal = ledger.ytdTaxableIncomeReal;

  if (isTaxable) {
    const grossReal = grossNominal / clock.cpiFactor;
    const taxBeforeReal = calculateCanadianTax(
      ledger.ytdTaxableIncomeReal,
      params.province,
      params.filingStatus,
    );
    const taxAfterReal = calculateCanadianTax(
      ledger.ytdTaxableIncomeReal + grossReal,
      params.province,
      params.filingStatus,
    );
    taxNominal = Math.max(0, taxAfterReal - taxBeforeReal) * clock.cpiFactor;
    nextYtdTaxableIncomeReal = ledger.ytdTaxableIncomeReal + grossReal;
  }

  const netNominal = Math.max(0, grossNominal - taxNominal);
  const fmt = (n: number) => `$${Math.round(n).toLocaleString('en-US')}`;

  ledger.postEntry({
    kind: 'income',
    clock,
    assetPostings: [
      { account: 'asset:undeployed_cash', amount: netNominal },
      ...(taxNominal > 0
        ? [{ account: 'expense:withholding_tax' as const, amount: taxNominal }]
        : []),
      { account: 'income:scheduled_income', amount: -grossNominal },
    ],
    wrapperPostings: [
      { account: 'wrapper:non_reg', amount: netNominal },
      ...(taxNominal > 0
        ? [{ account: 'expense:withholding_tax' as const, amount: taxNominal }]
        : []),
      { account: 'income:scheduled_income', amount: -grossNominal },
    ],
    nonRegAcb: ledger.nonRegAcb + netNominal,
    ytdTaxableIncomeReal: nextYtdTaxableIncomeReal,
    transaction: {
      type: 'income',
      amountNominal: netNominal,
      requestedNominal: grossNominal,
      reason: command.description,
      detail: isTaxable
        ? `Taxable income · Gross ${fmt(grossNominal)} / Tax ${fmt(taxNominal)} / Net ${fmt(netNominal)} deposited to Non-Reg cash`
        : 'Non-taxable income · Deposited to Non-Reg cash',
      commandId: command.id,
      commandSource: 'scheduled',
      ...(command.date ? { dateOverride: command.date } : {}),
      ...(command.appliedDate ? { appliedDate: command.appliedDate } : {}),
    },
  });
}

/**
 * Move investments pro rata into the cash reserve on the DoubleEntryLedger.
 */
export function applyCashReserveRefillOnLedger(
  ledger: DoubleEntryLedger,
  command: CashReserveRefillCommand,
  clock: LedgerClock,
): void {
  const totalInvestable = ledger.totalInvestable;
  const applied = Math.min(command.amount, totalInvestable);
  if (applied <= 0) return;

  const remainingRatio =
    totalInvestable > 0 ? (totalInvestable - applied) / totalInvestable : 0;
  const eqDelta = ledger.equities * remainingRatio - ledger.equities;
  const cashDelta = ledger.undeployedCash * remainingRatio - ledger.undeployedCash;

  const ratio = totalInvestable > 0 ? applied / totalInvestable : 0;
  const refillScale = Math.max(0, 1 - ratio);
  const accountsBefore = ledger.accountBalances;
  const nonRegDelta = Math.max(0, accountsBefore.non_reg * refillScale) - accountsBefore.non_reg;
  const tfsaDelta = Math.max(0, accountsBefore.tfsa * refillScale) - accountsBefore.tfsa;
  const rrspDelta = Math.max(0, accountsBefore.rrsp * refillScale) - accountsBefore.rrsp;
  const wrapperReserveDelta = -(nonRegDelta + tfsaDelta + rrspDelta);

  ledger.postEntry({
    kind: 'cash_reserve_refill',
    clock,
    assetPostings: [
      { account: 'asset:equities', amount: eqDelta },
      { account: 'asset:undeployed_cash', amount: cashDelta },
      { account: 'asset:cash_reserve', amount: applied },
    ],
    wrapperPostings: [
      { account: 'wrapper:non_reg', amount: nonRegDelta },
      { account: 'wrapper:tfsa', amount: tfsaDelta },
      { account: 'wrapper:rrsp', amount: rrspDelta },
      { account: 'wrapper:cash_reserve', amount: wrapperReserveDelta },
    ],
    nonRegAcb: ledger.nonRegAcb * refillScale,
    transaction: {
      type: 'sell',
      amountNominal: command.amount,
      reason: 'Refill Cash Reserve',
      detail: 'Market recovered: moved investments into the cash reserve',
    },
  });
}

/**
 * Settle annual non-registered tax on the DoubleEntryLedger.
 */
export function applyAnnualTaxOnLedger(
  ledger: DoubleEntryLedger,
  command: AnnualTaxCommand,
  clock: LedgerClock,
): void {
  const nextYtdTaxableIncomeReal =
    ledger.ytdTaxableIncomeReal + command.taxableAddedReal;
  const annualTaxNominal = command.taxNominal;

  if (annualTaxNominal <= 0.01) {
    ledger.addTaxableIncomeReal(command.taxableAddedReal);
    return;
  }

  const prevNonReg = ledger.accountBalances.non_reg;
  const fromNonReg = Math.min(prevNonReg, annualTaxNominal);
  let nextNonRegAcb = ledger.nonRegAcb;
  let cashUsed = 0;
  let eqSold = 0;

  if (fromNonReg > 0.01) {
    nextNonRegAcb *= Math.max(0, 1 - fromNonReg / prevNonReg);
    cashUsed = Math.min(ledger.undeployedCash, fromNonReg);
    const eqShortfall = fromNonReg - cashUsed;
    if (eqShortfall > 0.01) {
      eqSold = Math.min(ledger.equities, eqShortfall);
      executeTradeOnLedger(
        ledger,
        {
          type: 'sell',
          amount: eqSold,
          reason: 'Sell for Annual Tax (Non-Reg)',
          detail: 'Sold Non-Reg equities to pay annual tax on interest, dividends & cap gains',
        },
        clock,
        { recordType: 'expense_sell' },
      );
    }
  }

  const paidFromCash =
    fromNonReg > 0.01 ? Math.min(ledger.undeployedCash, cashUsed + eqSold) : 0;
  const remTax = annualTaxNominal - fromNonReg;
  const fromReserve =
    remTax > 0.01 && ledger.cashReserve > 0.01
      ? Math.min(ledger.cashReserve, remTax)
      : 0;

  ledger.postEntry({
    kind: 'tax',
    clock,
    assetPostings: [
      { account: 'asset:undeployed_cash', amount: -paidFromCash },
      { account: 'asset:cash_reserve', amount: -fromReserve },
      { account: 'expense:annual_tax', amount: paidFromCash + fromReserve },
    ],
    wrapperPostings: [
      { account: 'wrapper:non_reg', amount: -fromNonReg },
      { account: 'wrapper:cash_reserve', amount: -fromReserve },
      { account: 'expense:annual_tax', amount: fromNonReg + fromReserve },
    ],
    nonRegAcb: nextNonRegAcb,
    ytdTaxableIncomeReal: nextYtdTaxableIncomeReal,
    transaction: {
      type: 'tax',
      amountNominal: annualTaxNominal,
      reason: 'Annual Non-Reg Tax',
      taxBreakdown: {
        interestNominal: command.interestNominal,
        interestReal: command.interestReal,
        dividendsNominal: command.dividendsNominal,
        dividendsReal: command.dividendsReal,
        realizedCapGainsNominal: command.realizedCapGainsNominal,
        realizedCapGainsReal: command.realizedCapGainsReal,
        taxPaidNominal: annualTaxNominal,
        taxPaidReal: command.taxReal,
      },
    },
  });
}

/** Record an informational wait-window event on the DoubleEntryLedger. */
export function recordWaitOnLedger(
  ledger: DoubleEntryLedger,
  input: { reason: string; detail?: string },
  clock: LedgerClock,
): void {
  ledger.postEntry({
    kind: 'wait',
    clock,
    assetPostings: [],
    wrapperPostings: [],
    transaction: {
      type: 'wait',
      amountNominal: 0,
      reason: input.reason,
      ...(input.detail ? { detail: input.detail } : {}),
    },
  });
}

/** Flush accumulated annual/partial-year dividend and interest info events. */
export function flushIncomeOnLedger(
  ledger: DoubleEntryLedger,
  income: IncomeAccumulator | undefined,
  clock: LedgerClock,
  partialYear: boolean,
): void {
  if (!income) return;
  const suffix = partialYear ? ' (Partial Year)' : '';
  if (income.dividendsTotal > 0.01) {
    ledger.postEntry({
      kind: 'dividend',
      clock,
      assetPostings: [],
      wrapperPostings: [],
      transaction: {
        type: 'dividend',
        amountNominal: income.dividendsTotal,
        reason: `${partialYear ? 'Dividends' : 'Annual Dividends'}${suffix}`,
        detail: 'Non-Reg (taxable) + TFSA/RRSP (tax-free) dividends, automatically reinvested',
      },
    });
  }
  if (income.interest > 0.01) {
    ledger.postEntry({
      kind: 'interest',
      clock,
      assetPostings: [],
      wrapperPostings: [],
      transaction: {
        type: 'interest',
        amountNominal: income.interest,
        reason: `${partialYear ? 'Cash Interest' : 'Annual Cash Interest'}${suffix}`,
        detail: 'Interest earned on the cash reserve and undeployed cash (reinvested into cash)',
      },
    });
  }
  income.dividendsTotal = 0;
  income.dividendsNonReg = 0;
  income.interest = 0;
}
