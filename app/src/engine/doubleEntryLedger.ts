import type {
  AccountType,
  AnnualTaxBreakdown,
  RemainingAccountBalances,
  TradeTransaction,
  WithdrawalAccountItem,
} from './types';

export type AssetAccount =
  | 'asset:equities'
  | 'asset:undeployed_cash'
  | 'asset:cash_reserve'
  | 'equity:opening_balance'
  | 'income:market_return'
  | 'income:cash_interest'
  | 'income:scheduled_income'
  | 'expense:spending'
  | 'expense:withholding_tax'
  | 'expense:annual_tax';

export type WrapperAccount =
  | 'wrapper:non_reg'
  | 'wrapper:tfsa'
  | 'wrapper:rrsp'
  | 'wrapper:cash_reserve'
  | 'equity:opening_balance'
  | 'income:market_return'
  | 'income:cash_interest'
  | 'income:scheduled_income'
  | 'expense:spending'
  | 'expense:withholding_tax'
  | 'expense:annual_tax';

export interface Posting<A extends string> {
  account: A;
  amount: number;
}

export type JournalEntryKind =
  | 'opening_balance'
  | 'market_return'
  | 'buy'
  | 'sell'
  | 'expense_sell'
  | 'cash_reserve_refill'
  | 'withdrawal'
  | 'tax'
  | 'wait'
  | 'dividend'
  | 'interest'
  | 'income';

export interface LedgerClock {
  date: string;
  ym: string;
  close: number;
  cpiFactor: number;
}

export interface JournalTransactionMeta {
  type: TradeTransaction['type'];
  amountNominal: number;
  reason: string;
  detail?: string;
  commandId?: string;
  commandSource?: 'strategy' | 'scheduled';
  requestedNominal?: number;
  unfundedNominal?: number;
  withdrawalBreakdown?: WithdrawalAccountItem[];
  taxBreakdown?: AnnualTaxBreakdown;
  dateOverride?: string;
  appliedDate?: string;
}

export interface JournalEntry {
  sequence: number;
  kind: JournalEntryKind;
  date: string;
  ym: string;
  sp500Close: number;
  cpiFactor: number;
  assetPostings: readonly Posting<AssetAccount>[];
  wrapperPostings: readonly Posting<WrapperAccount>[];
  balancesAfter: {
    equities: number;
    undeployedCash: number;
    cashReserve: number;
    accountBalances: Record<AccountType, number>;
    nonRegAcb: number;
  };
  transaction?: JournalTransactionMeta;
}

export interface PostEntryInput {
  kind: JournalEntryKind;
  clock: LedgerClock;
  assetPostings: readonly Posting<AssetAccount>[];
  wrapperPostings: readonly Posting<WrapperAccount>[];
  transaction?: JournalTransactionMeta;
  nonRegAcb?: number;
  ytdTaxableIncomeReal?: number;
  ytdNonRegInterestNominal?: number;
  ytdNonRegDividendsNominal?: number;
  ytdNonRegRealizedCapGainsNominal?: number;
}

export interface CreateDoubleEntryLedgerInput {
  equities: number;
  undeployedCash: number;
  cashReserve: number;
  accountBalances: Record<AccountType, number>;
  nonRegAcb: number;
  date: string;
  ym: string;
  close: number;
  recordJournal?: boolean;
}

/**
 * Verify that a set of postings is finite and sums to zero within tolerance.
 */
export function assertBalancedPostings<A extends string>(
  postings: readonly Posting<A>[],
  label: string,
  tolerance = 1e-6,
): void {
  let sum = 0;
  for (let i = 0; i < postings.length; i += 1) {
    const amount = postings[i].amount;
    if (!Number.isFinite(amount)) {
      throw new Error(
        `Non-finite ${label} posting amount for ${postings[i].account}: ${amount}`,
      );
    }
    sum += amount;
  }
  if (Math.abs(sum) > tolerance) {
    throw new Error(
      `Unbalanced ${label} postings (sum=${sum}, tolerance=${tolerance})`,
    );
  }
}

function createZeroAssetBalances(): Record<AssetAccount, number> {
  return {
    'asset:equities': 0,
    'asset:undeployed_cash': 0,
    'asset:cash_reserve': 0,
    'equity:opening_balance': 0,
    'income:market_return': 0,
    'income:cash_interest': 0,
    'income:scheduled_income': 0,
    'expense:spending': 0,
    'expense:withholding_tax': 0,
    'expense:annual_tax': 0,
  };
}

function createZeroWrapperBalances(): Record<WrapperAccount, number> {
  return {
    'wrapper:non_reg': 0,
    'wrapper:tfsa': 0,
    'wrapper:rrsp': 0,
    'wrapper:cash_reserve': 0,
    'equity:opening_balance': 0,
    'income:market_return': 0,
    'income:cash_interest': 0,
    'income:scheduled_income': 0,
    'expense:spending': 0,
    'expense:withholding_tax': 0,
    'expense:annual_tax': 0,
  };
}

function clampBalanceSheetValue(value: number): number {
  return Math.abs(value) < 1e-9 ? 0 : Math.max(0, value);
}

/**
 * Double-entry accounting ledger maintaining both Asset/Liquidity accounts
 * (equities, undeployed cash, cash reserve) and Tax-Wrapper accounts
 * (Non-Reg, TFSA, RRSP, cash reserve) as a single source of truth.
 */
export class DoubleEntryLedger {
  readonly assetBalances: Record<AssetAccount, number> = createZeroAssetBalances();
  readonly wrapperBalances: Record<WrapperAccount, number> = createZeroWrapperBalances();
  nonRegAcb: number;
  ytdTaxableIncomeReal = 0;
  ytdNonRegInterestNominal = 0;
  ytdNonRegDividendsNominal = 0;
  ytdNonRegRealizedCapGainsNominal = 0;
  readonly journal: JournalEntry[] | undefined;
  private nextSequence = 1;

  constructor(init: CreateDoubleEntryLedgerInput) {
    this.nonRegAcb = init.nonRegAcb;
    this.journal = init.recordJournal ? [] : undefined;

    const totalAssets = init.equities + init.undeployedCash + init.cashReserve;
    const totalWrappers =
      init.accountBalances.non_reg +
      init.accountBalances.tfsa +
      init.accountBalances.rrsp +
      init.cashReserve;

    const assetPostings: Posting<AssetAccount>[] = [
      { account: 'asset:equities', amount: init.equities },
      { account: 'asset:undeployed_cash', amount: init.undeployedCash },
      { account: 'asset:cash_reserve', amount: init.cashReserve },
      { account: 'equity:opening_balance', amount: -totalAssets },
    ];
    const wrapperPostings: Posting<WrapperAccount>[] = [
      { account: 'wrapper:non_reg', amount: init.accountBalances.non_reg },
      { account: 'wrapper:tfsa', amount: init.accountBalances.tfsa },
      { account: 'wrapper:rrsp', amount: init.accountBalances.rrsp },
      { account: 'wrapper:cash_reserve', amount: init.cashReserve },
      { account: 'equity:opening_balance', amount: -totalWrappers },
    ];

    this.postEntry({
      kind: 'opening_balance',
      clock: {
        date: init.date,
        ym: init.ym,
        close: init.close,
        cpiFactor: 1,
      },
      assetPostings,
      wrapperPostings,
    });
  }

  get equities(): number {
    return this.assetBalances['asset:equities'];
  }

  get undeployedCash(): number {
    return this.assetBalances['asset:undeployed_cash'];
  }

  get cashReserve(): number {
    return this.assetBalances['asset:cash_reserve'];
  }

  get accountBalances(): Record<AccountType, number> {
    return {
      non_reg: this.wrapperBalances['wrapper:non_reg'],
      tfsa: this.wrapperBalances['wrapper:tfsa'],
      rrsp: this.wrapperBalances['wrapper:rrsp'],
    };
  }

  get totalInvestable(): number {
    return this.equities + this.undeployedCash;
  }

  get totalWealth(): number {
    return this.equities + this.undeployedCash + this.cashReserve;
  }

  snapshotRemainingAccounts(cpiFactor: number): RemainingAccountBalances {
    const nonReg = this.wrapperBalances['wrapper:non_reg'];
    const tfsa = this.wrapperBalances['wrapper:tfsa'];
    const rrsp = this.wrapperBalances['wrapper:rrsp'];
    const cashReserve = this.assetBalances['asset:cash_reserve'];
    return {
      nonRegNominal: nonReg,
      tfsaNominal: tfsa,
      rrspNominal: rrsp,
      cashReserveNominal: cashReserve,
      nonRegReal: nonReg / cpiFactor,
      tfsaReal: tfsa / cpiFactor,
      rrspReal: rrsp / cpiFactor,
      cashReserveReal: cashReserve / cpiFactor,
    };
  }

  postEntry(input: PostEntryInput): JournalEntry | undefined {
    assertBalancedPostings(input.assetPostings, `${input.kind} asset`);
    assertBalancedPostings(input.wrapperPostings, `${input.kind} wrapper`);

    for (let i = 0; i < input.assetPostings.length; i += 1) {
      const { account, amount } = input.assetPostings[i];
      const next = this.assetBalances[account] + amount;
      this.assetBalances[account] = account.startsWith('asset:')
        ? clampBalanceSheetValue(next)
        : next;
    }

    for (let i = 0; i < input.wrapperPostings.length; i += 1) {
      const { account, amount } = input.wrapperPostings[i];
      const next = this.wrapperBalances[account] + amount;
      this.wrapperBalances[account] = account.startsWith('wrapper:')
        ? clampBalanceSheetValue(next)
        : next;
    }

    if (input.nonRegAcb !== undefined) {
      this.nonRegAcb = input.nonRegAcb;
    }
    if (input.ytdTaxableIncomeReal !== undefined) {
      this.ytdTaxableIncomeReal = input.ytdTaxableIncomeReal;
    }
    if (input.ytdNonRegInterestNominal !== undefined) {
      this.ytdNonRegInterestNominal = input.ytdNonRegInterestNominal;
    }
    if (input.ytdNonRegDividendsNominal !== undefined) {
      this.ytdNonRegDividendsNominal = input.ytdNonRegDividendsNominal;
    }
    if (input.ytdNonRegRealizedCapGainsNominal !== undefined) {
      this.ytdNonRegRealizedCapGainsNominal = input.ytdNonRegRealizedCapGainsNominal;
    }

    if (!this.journal) {
      return undefined;
    }

    const entry: JournalEntry = {
      sequence: this.nextSequence++,
      kind: input.kind,
      date: input.clock.date,
      ym: input.clock.ym,
      sp500Close: input.clock.close,
      cpiFactor: input.clock.cpiFactor,
      assetPostings: input.assetPostings,
      wrapperPostings: input.wrapperPostings,
      balancesAfter: {
        equities: this.equities,
        undeployedCash: this.undeployedCash,
        cashReserve: this.cashReserve,
        accountBalances: this.accountBalances,
        nonRegAcb: this.nonRegAcb,
      },
      ...(input.transaction ? { transaction: input.transaction } : {}),
    };
    this.journal.push(entry);
    return entry;
  }

  resetAnnualYtd(includeTaxableIncome: boolean): void {
    this.ytdNonRegInterestNominal = 0;
    this.ytdNonRegDividendsNominal = 0;
    this.ytdNonRegRealizedCapGainsNominal = 0;
    if (includeTaxableIncome) {
      this.ytdTaxableIncomeReal = 0;
    }
  }

  addTaxableIncomeReal(amountReal: number): void {
    if (Number.isFinite(amountReal) && amountReal !== 0) {
      this.ytdTaxableIncomeReal += amountReal;
    }
  }

  verifyTrialBalance(tolerance = 1e-4): { ok: boolean; errors: string[] } {
    const errors: string[] = [];

    let assetSum = 0;
    for (const val of Object.values(this.assetBalances)) {
      assetSum += val;
    }
    if (Math.abs(assetSum) > tolerance) {
      errors.push(`Asset ledger out of balance by ${assetSum}`);
    }

    let wrapperSum = 0;
    for (const val of Object.values(this.wrapperBalances)) {
      wrapperSum += val;
    }
    if (Math.abs(wrapperSum) > tolerance) {
      errors.push(`Wrapper ledger out of balance by ${wrapperSum}`);
    }

    const reserveDiff =
      this.assetBalances['asset:cash_reserve'] -
      this.wrapperBalances['wrapper:cash_reserve'];
    if (Math.abs(reserveDiff) > tolerance) {
      errors.push(`Cash reserve mismatch between asset and wrapper ledgers: ${reserveDiff}`);
    }

    const investableDiff =
      this.totalInvestable -
      (this.wrapperBalances['wrapper:non_reg'] +
        this.wrapperBalances['wrapper:tfsa'] +
        this.wrapperBalances['wrapper:rrsp']);
    if (Math.abs(investableDiff) > tolerance) {
      errors.push(`Investable vs tax-wrapper mismatch: ${investableDiff}`);
    }

    return { ok: errors.length === 0, errors };
  }

  assertTrialBalance(tolerance = 1e-4): void {
    const check = this.verifyTrialBalance(tolerance);
    if (!check.ok) {
      throw new Error(`Trial balance failed:\n${check.errors.join('\n')}`);
    }
  }
}

export function createDoubleEntryLedger(
  init: CreateDoubleEntryLedgerInput,
): DoubleEntryLedger {
  return new DoubleEntryLedger(init);
}

/**
 * Project user-facing TradeTransactions purely from the posted DoubleEntryLedger journal.
 */
export function projectTransactions(
  journal: readonly JournalEntry[],
): TradeTransaction[] {
  const transactions: TradeTransaction[] = [];
  for (let i = 0; i < journal.length; i += 1) {
    const entry = journal[i];
    const tx = entry.transaction;
    if (!tx) continue;
    if (tx.type !== 'wait' && tx.amountNominal <= 0.01 && !tx.commandId) continue;

    const { equities, undeployedCash, cashReserve, accountBalances, nonRegAcb } = entry.balancesAfter;
    const cpi = entry.cpiFactor;

    transactions.push({
      type: tx.type,
      date: tx.dateOverride ?? entry.date,
      ...(tx.appliedDate ? { appliedDate: tx.appliedDate } : {}),
      ym: entry.ym,
      amountNominal: tx.amountNominal,
      amountReal: tx.amountNominal / cpi,
      equitiesNominal: equities,
      cashNominal: undeployedCash,
      equitiesReal: equities / cpi,
      cashReal: undeployedCash / cpi,
      sp500Close: entry.sp500Close,
      reason: tx.reason,
      commandSource: tx.commandSource ?? 'strategy',
      remainingAccounts: {
        nonRegNominal: accountBalances.non_reg,
        nonRegAcbNominal: nonRegAcb,
        tfsaNominal: accountBalances.tfsa,
        rrspNominal: accountBalances.rrsp,
        cashReserveNominal: cashReserve,
        nonRegReal: accountBalances.non_reg / cpi,
        nonRegAcbReal: nonRegAcb / cpi,
        tfsaReal: accountBalances.tfsa / cpi,
        rrspReal: accountBalances.rrsp / cpi,
        cashReserveReal: cashReserve / cpi,
      },
      ...(tx.detail ? { detail: tx.detail } : {}),
      ...(tx.commandId ? { commandId: tx.commandId } : {}),
      ...(tx.requestedNominal !== undefined ? { requestedNominal: tx.requestedNominal } : {}),
      ...(tx.unfundedNominal !== undefined ? { unfundedNominal: tx.unfundedNominal } : {}),
      ...(tx.withdrawalBreakdown ? { withdrawalBreakdown: tx.withdrawalBreakdown } : {}),
      ...(tx.taxBreakdown ? { taxBreakdown: tx.taxBreakdown } : {}),
    });
  }
  return transactions;
}
