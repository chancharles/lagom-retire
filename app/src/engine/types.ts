import type { JournalEntry } from './doubleEntryLedger';

export interface RawSp500Entry {
  d: string;
  c: number;
}

export interface RawSp500File {
  symbol: string;
  name: string;
  source: string;
  downloadedAt: string;
  startDate: string;
  endDate: string;
  count: number;
  data: RawSp500Entry[];
}

export interface MonthlyPoint {
  ym: string;
  year: number;
  month: number;
  close: number;
  priceReturn: number;
  ath: number;
  athDate: string;
  marketDrawdown: number;
}

export interface DailyPoint {
  date: string;
  ym: string;
  year: number;
  month: number;
  close: number;
  priceReturn: number;
  ath: number;
  athDate: string;
  marketDrawdown: number;
  isMonthEnd: boolean;
  daysInMonth: number;
}

export interface DipBuyAthSellState {
  buyTier: number;
  buyCycleStartCash: number;
  cycleAth: number;
  cycleAthDate: string;
  sellTier: number;
  sellCycleStartInvested: number;
}

export type DeploymentStrategy =
  | 'lump_sum'
  | 'all_cash'
  | 'dca'
  | 'drawdown_tranches';

export type WithdrawalStrategy =
  | 'fixed'
  | 'cash_bucket'
  | 'guardrails'
  | 'cash_bucket_guardrails';

export type CashReserveMode = 'dynamic_bucket' | 'spend_first';

export type MarketTimingStrategy = 'buy_and_hold' | 'drawdown_exit' | 'dip_buy_ath_sell';

export type SimulationGranularity = 'monthly' | 'daily';

export type RebalanceMode = 'annual' | 'threshold' | 'none';

export type AthTriggerIndex = 'sp500' | 'nasdaq';

export type GridIndexScope = 'sp500' | 'nasdaq' | 'both';

export type DrawdownReference = 'ath' | 'local_peak';

export interface NasdaqLookup {
  monthlyByYm: Map<string, MonthlyPoint>;
  dailyByDate: Map<string, DailyPoint>;
}

export type AccountType = 'non_reg' | 'tfsa' | 'rrsp';

export type ScheduledEventKind = 'expense' | 'taxable_income' | 'non_taxable_income';
export type ScheduledEventFrequency = 'one_time' | 'periodic';

export interface ScheduledExpenseCommand {
  id: string;
  /** Event category; defaults to 'expense' for legacy commands. */
  kind?: ScheduledEventKind;
  /** Frequency mode; defaults to 'one_time' for legacy commands. */
  frequency?: ScheduledEventFrequency;
  /** Interval in months for periodic events (integer >= 1). */
  intervalMonths?: number;
  /** 1-based starting retirement year for periodic events. */
  startYear?: number;
  /** 1-based ending retirement year for periodic events. */
  endYear?: number;
  /** Elapsed years from the cohort's retirement start (one-time events). */
  yearsAfterStart?: number;
  /** Legacy absolute date, retained for commands saved by older versions. */
  date?: string;
  /** Populated by the step scheduler with the day/month step that applies it. */
  appliedDate?: string;
  description: string;
  /** Amount in today's (Day-1 real) dollars; inflated by cpiFactor at execution. */
  amountReal?: number;
  /** Legacy nominal amount at event date; retained for older saved commands & tests. */
  amountNominal?: number;
}

export type ProvinceCode =
  | 'ON'
  | 'BC'
  | 'AB'
  | 'QC'
  | 'MB'
  | 'SK'
  | 'NS'
  | 'NB'
  | 'NL'
  | 'PE';

export type FilingStatus = 'single' | 'couple';

export type OptimizerPriorityMetric = 'wealth' | 'min_tight_years';

export type OptimizerEvaluationScope = 'single_year' | 'all_years';

export interface SimulationParams {
  // Accounts & FX
  nonRegCad: number;
  nonRegUsd: number;
  fxUsdToCad: number;
  tfsaCad: number;
  rrspCad: number;
  cashReserveCad: number;

  // Spending & Horizon
  annualSpendingCad: number;
  inflationRate: number;
  horizonYears: number;
  province: ProvinceCode;
  filingStatus: FilingStatus;
  endingWealthAfterTax: boolean;
  tightThresholdPct: number;
  /** When true, partial-horizon cohorts count toward survival/tightness stats. */
  includePartialHorizon: boolean;
  nonRegUnrealizedGainPct: number;
  cppOasAnnualCad: number;
  cppOasStartYear: number;
  otherIncomeAnnualCad: number;
  otherIncomeStartYear: number;

  // Portfolio & Returns
  currentEquityPct: number;
  equityTargetPct: number;
  nasdaqEquityPct: number;
  dividendYield: number;
  nasdaqDividendYield: number;
  cashYield: number;
  mer: number;
  rebalanceMode: RebalanceMode;

  // Strategy Controls
  deploymentStrategy: DeploymentStrategy;
  initialWaitMonths: number;
  dcaMonths: number;
  dcaStepMonths: number;
  day1EquityPct: number;
  withdrawalStrategy: WithdrawalStrategy;
  cashReserveMode: CashReserveMode;
  bucketDrawdownThreshold: number;
  guardrailCutPct: number;
  marketTimingStrategy: MarketTimingStrategy;
  athTriggerIndex: AthTriggerIndex;
  drawdownReference: DrawdownReference;
  drawdownExitDropPct: number;
  drawdownExitReentryMonths: number;
  drawdownExitSpreadMonths: number;
  drawdownExitSpreadStepMonths: number;
  simulationGranularity: SimulationGranularity;
  withdrawalOrder: AccountType[];
}

export type FundingSource =
  | 'portfolio'
  | 'cash_reserve'
  | 'mixed'
  | 'cpp_oas'
  | 'depleted';

export interface MonthlySnapshot {
  monthIndex: number;
  yearNumber: number;
  ym: string;
  equitiesNominal: number;
  cashReserveNominal: number;
  undeployedCashNominal: number;
  totalNominal: number;
  nonRegNominal: number;
  tfsaNominal: number;
  rrspNominal: number;
  annualExpenseNominal: number;
  equitiesReal: number;
  cashReserveReal: number;
  undeployedCashReal: number;
  totalReal: number;
  nonRegReal: number;
  tfsaReal: number;
  rrspReal: number;
  annualExpenseReal: number;
  withdrawalNominal: number;
  withdrawalReal: number;
  fundingSource: FundingSource;
  sp500Close: number;
  sp500Drawdown: number;
  portfolioRealDrawdown: number;
}

export interface WithdrawalAccountItem {
  account: AccountType | 'cash_reserve';
  grossNominal: number;
  grossReal: number;
  netNominal: number;
  netReal: number;
}

export interface RemainingAccountBalances {
  nonRegNominal: number;
  nonRegAcbNominal?: number;
  tfsaNominal: number;
  rrspNominal: number;
  cashReserveNominal: number;
  nonRegReal: number;
  nonRegAcbReal?: number;
  tfsaReal: number;
  rrspReal: number;
  cashReserveReal: number;
}

export interface AnnualTaxBreakdown {
  interestNominal: number;
  interestReal: number;
  dividendsNominal: number;
  dividendsReal: number;
  realizedCapGainsNominal: number;
  realizedCapGainsReal: number;
  taxPaidNominal: number;
  taxPaidReal: number;
}

export interface TradeTransaction {
  type: 'buy' | 'sell' | 'expense_sell' | 'tax' | 'wait' | 'withdrawal' | 'dividend' | 'interest' | 'income';
  date: string;
  appliedDate?: string;
  ym: string;
  amountNominal: number;
  amountReal: number;
  equitiesNominal: number;
  cashNominal: number;
  equitiesReal: number;
  cashReal: number;
  sp500Close: number;
  reason: string;
  detail?: string;
  commandId?: string;
  commandSource?: 'strategy' | 'scheduled';
  requestedNominal?: number;
  unfundedNominal?: number;
  withdrawalBreakdown?: WithdrawalAccountItem[];
  remainingAccounts?: RemainingAccountBalances;
  taxBreakdown?: AnnualTaxBreakdown;
}

export interface CohortResult {
  startYm: string;
  startYear: number;
  endYm: string;
  yearsSimulated: number;
  isPartial: boolean;
  survived: boolean;
  depletionYear: number | null;
  startingTotalCad: number;
  startingInvestableCad: number;
  endingTotalNominal: number;
  endingTotalReal: number;
  endingAfterTaxReal?: number;
  endingAfterTaxNominal?: number;
  endingEstateTaxReal?: number;
  endingEstateTaxNominal?: number;
  wealthAt5YrReal?: number | null;
  wealthAt5YrNominal?: number | null;
  wealthAt10YrReal?: number | null;
  wealthAt10YrNominal?: number | null;
  minTotalNominal: number;
  minTotalReal: number;
  tightMonths: number;
  maxRealPortfolioDrawdown: number;
  maxSp500DrawdownY1to5: number;
  maxSp500DrawdownY1to10: number;
  longestUnderwaterMonths: number;
  totalWithdrawnReal: number;
  snapshots: MonthlySnapshot[];
  transactions?: TradeTransaction[];
  journal?: JournalEntry[];
}

export interface GauntletSummary {
  completeCohorts: CohortResult[];
  partialCohorts: CohortResult[];
  survivalCount: number;
  totalCompleteCount: number;
  survivalRate: number;
  medianEndingReal: number;
  p10EndingReal: number;
  worstEndingReal: number;
  medianEndingNominal: number;
  p10EndingNominal: number;
  worstEndingNominal: number;
  medianEndingAfterTaxReal?: number;
  p10EndingAfterTaxReal?: number;
  worstEndingAfterTaxReal?: number;
  medianEndingAfterTaxNominal?: number;
  p10EndingAfterTaxNominal?: number;
  worstEndingAfterTaxNominal?: number;
  medianWealthAt5YrReal?: number | null;
  medianWealthAt5YrNominal?: number | null;
  medianWealthAt10YrReal?: number | null;
  medianWealthAt10YrNominal?: number | null;
  worstDepletionYear: number | null;
}

export interface StrategyComparisonRow {
  id: string;
  label: string;
  description: string;
  survivalRate: number;
  survivalCount: number;
  totalCompleteCount: number;
  medianEndingReal: number;
  p10EndingReal: number;
  worstEndingReal: number;
  worstDepletionYear: number | null;
  medianMaxDrawdown: number;
}

export interface DeploymentCombinationConfig {
  id: string;
  label: string;
  deploymentStrategy: DeploymentStrategy;
  marketTimingStrategy: MarketTimingStrategy;
  params: SimulationParams;
}

export interface YearStrategyResult {
  id: string;
  label: string;
  deploymentStrategy: DeploymentStrategy;
  marketTimingStrategy: MarketTimingStrategy;
  startYm: string;
  endYm: string;
  yearsSimulated: number;
  isPartial: boolean;
  survived: boolean;
  depletionYear: number | null;
  endingTotalReal: number;
  endingTotalNominal: number;
  endingAfterTaxReal?: number;
  endingAfterTaxNominal?: number;
  endingEstateTaxReal?: number;
  endingEstateTaxNominal?: number;
  wealthAt5YrReal?: number | null;
  wealthAt5YrNominal?: number | null;
  wealthAt10YrReal?: number | null;
  wealthAt10YrNominal?: number | null;
  minTotalReal: number;
  tightMonths: number;
  maxRealPortfolioDrawdown: number;
  longestUnderwaterMonths: number;
  survivalCount?: number;
  cohortCount?: number;
  survivalRate?: number;
  paramsPatch?: Partial<SimulationParams>;
}

export interface YearStrategySummary {
  year: number;
  startYm: string;
  endYm: string;
  eraLabel: string;
  yearsSimulated: number;
  isPartial: boolean;
  evaluationScope?: OptimizerEvaluationScope;
  selectedYears?: number[];
  cohortCount?: number;
  totalCount: number;
  survivedCount: number;
  bestStrategy: YearStrategyResult | null;
  surviving: YearStrategyResult[];
  depleted: YearStrategyResult[];
}

export interface CrisisPreset {
  id: string;
  ym: string;
  label: string;
  shortLabel: string;
  description: string;
}
