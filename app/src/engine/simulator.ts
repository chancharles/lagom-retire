import {
  calculateCanadianTax,
  getAccountInclusionRate,
  solveGrossWithdrawal,
} from './canadianTax';
import {
  applyAccountBalanceCommands,
  applyCashReserveDebitCommand,
  applyCashReserveRefillCommand,
  applyPortfolioCashDebitCommand,
  applyPortfolioTradeCommand,
  generateAccountBalanceCommands,
  generateCashReserveDebitCommand,
  generateCashReserveRefillCommand,
  generatePortfolioCashDebitCommand,
  generatePortfolioTradeCommand,
} from './accountLedger';
import { INITIAL_SIMULATION_PARAMS } from './config';
import { describeHistoricalEra, findDailyMonthEndIndex } from './sp500';
import type {
  AccountType,
  AthTriggerIndex,
  CohortResult,
  DailyPoint,
  DeploymentCombinationConfig,
  DeploymentStrategy,
  DipBuyAthSellState,
  DrawdownReference,
  FundingSource,
  GauntletSummary,
  GridIndexScope,
  MarketTimingStrategy,
  MonthlyPoint,
  MonthlySnapshot,
  NasdaqLookup,
  OptimizerPriorityMetric,
  RebalanceMode,
  SimulationParams,
  StrategyComparisonRow,
  TradeTransaction,
  WithdrawalAccountItem,
  YearStrategyResult,
  YearStrategySummary,
} from './types';

export interface SimulateCohortOptions {
  recordTransactions?: boolean;
  nasdaqLookup?: NasdaqLookup;
}

export const DEFAULT_PARAMS: SimulationParams = INITIAL_SIMULATION_PARAMS;

function initAccountBalances(params: SimulationParams): Record<AccountType, number> {
  return {
    non_reg: Math.max(0, params.nonRegCad + params.nonRegUsd * params.fxUsdToCad),
    tfsa: Math.max(0, params.tfsaCad),
    rrsp: Math.max(0, params.rrspCad),
  };
}

export function isCashStartStrategy(
  params: Pick<SimulationParams, 'currentEquityPct'>,
): boolean {
  return params.currentEquityPct <= 0;
}

function initNonRegAcb(
  nonRegBalance: number,
  params: SimulationParams,
): number {
  if (isCashStartStrategy(params)) {
    return nonRegBalance;
  }
  const gainPct = Math.max(0, Math.min(1, params.nonRegUnrealizedGainPct));
  return nonRegBalance * (1 - gainPct);
}

function scaleAccountBalances(
  balances: Record<AccountType, number>,
  factor: number,
): Record<AccountType, number> {
  return {
    non_reg: Math.max(0, balances.non_reg * factor),
    tfsa: Math.max(0, balances.tfsa * factor),
    rrsp: Math.max(0, balances.rrsp * factor),
  };
}

function getDrawdownExitThreshold(params: SimulationParams): number {
  return -Math.abs(params.drawdownExitDropPct);
}

export function getDrawdownExitTotalTranches(
  params: Pick<
    SimulationParams,
    'drawdownExitSpreadMonths' | 'drawdownExitSpreadStepMonths'
  >,
): number {
  const spread = Math.max(1, Math.round(params.drawdownExitSpreadMonths));
  const step = Math.max(
    1,
    Math.min(12, Math.round(params.drawdownExitSpreadStepMonths)),
  );
  return Math.max(1, Math.ceil(spread / step));
}

function deployDrawdownExitTranche(
  equities: number,
  undeployedCash: number,
  targetEqWeight: number,
  tranchesRemaining: number,
): {
  equities: number;
  undeployedCash: number;
  nextRemaining: number;
  deployedAmt: number;
} {
  const remaining = Math.max(1, Math.round(tranchesRemaining));
  const total = equities + undeployedCash;
  const clampedEq = Math.max(0, Math.min(1, targetEqWeight));
  const targetEq = total * clampedEq;
  const needed = Math.max(0, targetEq - equities);
  const deployAmt =
    remaining <= 1
      ? Math.min(undeployedCash, needed)
      : Math.min(undeployedCash, needed / remaining);
  return {
    equities: equities + deployAmt,
    undeployedCash: Math.max(0, undeployedCash - deployAmt),
    nextRemaining: remaining - 1,
    deployedAmt: deployAmt,
  };
}

const THRESHOLD_EPS = 1e-9;
const DIP_BUY_THRESHOLDS = [-0.15, -0.3, -0.4] as const;
const DIP_BUY_FRACTIONS = [0.2, 0.4, 1.0] as const;
const ATH_SELL_THRESHOLDS = [0.15, 0.3, 0.4] as const;
const ATH_SELL_FRACTIONS = [0.2, 0.3, 1.0] as const;

export function getStartingInvestableCad(params: SimulationParams): number {
  return (
    params.nonRegCad +
    params.nonRegUsd * params.fxUsdToCad +
    params.tfsaCad +
    params.rrspCad
  );
}

function getEffectiveInitialWaitMonths(params: SimulationParams): number {
  if (
    params.marketTimingStrategy === 'dip_buy_ath_sell' ||
    params.deploymentStrategy === 'all_cash'
  ) {
    return 0;
  }
  return Math.max(0, Math.min(6, Math.round(params.initialWaitMonths)));
}

function getTargetEquityWeight(params: SimulationParams, monthOffset: number): number {
  if (
    params.deploymentStrategy !== 'glidepath' ||
    params.marketTimingStrategy === 'dip_buy_ath_sell'
  ) {
    return params.equityTargetPct;
  }
  const waitMonths = getEffectiveInitialWaitMonths(params);
  const elapsed = Math.max(0, monthOffset - waitMonths);
  const totalMonths = Math.max(1, params.glidepathYears * 12);
  const progress = Math.min(1, elapsed / totalMonths);
  return (
    params.day1EquityPct +
    (params.equityTargetPct - params.day1EquityPct) * progress
  );
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const weight = idx - lo;
  return sorted[lo] * (1 - weight) + sorted[hi] * weight;
}

function rebalancePortfolio(
  equities: number,
  undeployedCash: number,
  targetEqWeight: number,
): { equities: number; undeployedCash: number } {
  const total = equities + undeployedCash;
  if (total <= 0) return { equities: 0, undeployedCash: 0 };
  const clampedTarget = Math.max(0, Math.min(1, targetEqWeight));
  return {
    equities: total * clampedTarget,
    undeployedCash: total * (1 - clampedTarget),
  };
}

function recordNonRegRealizedGain(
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

function formatAccountLabel(acct: AccountType | 'cash_reserve'): string {
  switch (acct) {
    case 'non_reg':
      return 'Non-Reg';
    case 'tfsa':
      return 'TFSA';
    case 'rrsp':
      return 'RRSP';
    case 'cash_reserve':
      return '5-Yr Reserve';
  }
}

function getRemainingAccountBalances(
  accountBalances: Record<AccountType, number>,
  cashReserve: number,
  cpiFactor: number,
) {
  return {
    nonRegNominal: accountBalances.non_reg,
    tfsaNominal: accountBalances.tfsa,
    rrspNominal: accountBalances.rrsp,
    cashReserveNominal: cashReserve,
    nonRegReal: accountBalances.non_reg / cpiFactor,
    tfsaReal: accountBalances.tfsa / cpiFactor,
    rrspReal: accountBalances.rrsp / cpiFactor,
    cashReserveReal: cashReserve / cpiFactor,
  };
}

type TradeCallback = (
  type: 'buy' | 'sell' | 'expense_sell' | 'tax' | 'wait' | 'withdrawal' | 'dividend' | 'interest',
  amountNominal: number,
  reason: string,
  detail: string | undefined,
  equitiesAfterNominal: number,
  cashAfterNominal: number,
  extra?: Pick<
    TradeTransaction,
    'withdrawalBreakdown' | 'remainingAccounts' | 'taxBreakdown'
  >,
) => void;

function executePortfolioTrade(
  balances: { equities: number; undeployedCash: number },
  command: { type: 'buy' | 'sell'; amount: number; reason: string; detail?: string },
  onTrade?: TradeCallback,
  recordType?: TradeTransaction['type'],
): { equities: number; undeployedCash: number } {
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
    );
  }
  return applied.balances;
}

function createInitialDipBuyAthSellState(
  startAth: number,
  startAthDate: string,
): DipBuyAthSellState {
  return {
    buyTier: 0,
    buyCycleStartCash: 0,
    cycleAth: startAth,
    cycleAthDate: startAthDate,
    sellTier: 0,
    sellCycleStartInvested: 0,
  };
}

function formatIndexNum(n: number): string {
  return n.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function applyDipBuyAthSell(
  close: number,
  ath: number,
  athDate: string,
  marketDrawdown: number,
  targetEqWeight: number,
  equities: number,
  undeployedCash: number,
  prevState: DipBuyAthSellState,
  onTrade?: TradeCallback,
  indexLabel = 'S&P',
  refLabel = 'ATH',
): {
  equities: number;
  undeployedCash: number;
  state: DipBuyAthSellState;
} {
  const state: DipBuyAthSellState = { ...prevState };
  const clampedTargetEq = Math.max(0, Math.min(1, targetEqWeight));

  // 1. Sitting in cash waiting for initial -15% drop: track rising ATH
  if (state.buyTier === 0 && equities <= 0.01) {
    if (marketDrawdown > DIP_BUY_THRESHOLDS[0] + THRESHOLD_EPS) {
      state.cycleAth = ath;
      state.cycleAthDate = athDate;
      return { equities, undeployedCash, state };
    }
  }

  // 2. Partial sell / new ATH followed by a new -15% crash -> start fresh buy cycle
  if (
    ath > state.cycleAth &&
    marketDrawdown <= DIP_BUY_THRESHOLDS[0] + THRESHOLD_EPS &&
    undeployedCash > 0.01
  ) {
    state.cycleAth = ath;
    state.cycleAthDate = athDate;
    state.buyTier = 0;
    state.buyCycleStartCash = 0;
    state.sellTier = 0;
    state.sellCycleStartInvested = 0;
  }

  // 3. Buy triggers (-15% -> 20%, -30% -> 40%, -40% -> remaining up to target equity allocation)
  const drawdownFromCycleAth = state.cycleAth > 0 ? close / state.cycleAth - 1 : 0;
  if (
    state.buyTier === 0 &&
    drawdownFromCycleAth <= DIP_BUY_THRESHOLDS[0] + THRESHOLD_EPS &&
    undeployedCash > 0.01
  ) {
    const total = equities + undeployedCash;
    state.buyCycleStartCash = Math.max(0, total * clampedTargetEq - equities);
  }
  while (
    state.buyTier < DIP_BUY_THRESHOLDS.length &&
    drawdownFromCycleAth <= DIP_BUY_THRESHOLDS[state.buyTier] + THRESHOLD_EPS &&
    undeployedCash > 0.01
  ) {
    const total = equities + undeployedCash;
    const maxEqGap = Math.max(0, total * clampedTargetEq - equities);
    if (maxEqGap <= 0.01) {
      state.buyTier += 1;
      continue;
    }
    const isLast = state.buyTier === DIP_BUY_THRESHOLDS.length - 1;
    const desiredAmt = isLast
      ? maxEqGap
      : state.buyCycleStartCash * DIP_BUY_FRACTIONS[state.buyTier];
    const buyAmt = Math.min(undeployedCash, maxEqGap, desiredAmt);
    const pctLabel = Math.round(Math.abs(DIP_BUY_THRESHOLDS[state.buyTier]) * 100);
    const ddPct = (drawdownFromCycleAth * 100).toFixed(1);
    const next = executePortfolioTrade(
      { equities, undeployedCash },
      {
        type: 'buy',
        amount: buyAmt,
        reason: `Dip Buy (-${pctLabel}% ${refLabel})`,
        detail: `${indexLabel} ${formatIndexNum(close)} vs ${indexLabel} ${refLabel} ${formatIndexNum(state.cycleAth)} (${state.cycleAthDate}) — ${ddPct}%, crossed -${pctLabel}%`,
      },
      onTrade,
    );
    equities = next.equities;
    undeployedCash = next.undeployedCash;
    state.buyTier += 1;
  }

  // 4. Sell triggers (+15% -> 20%, +30% -> 30%, +40% -> all of equity balance when selling begins)
  if (equities > 0.01 && state.cycleAth > 0 && state.sellTier < ATH_SELL_THRESHOLDS.length) {
    const gainAboveCycleAth = close / state.cycleAth - 1;
    if (state.sellTier === 0 && gainAboveCycleAth >= ATH_SELL_THRESHOLDS[0] - THRESHOLD_EPS) {
      state.sellCycleStartInvested = equities;
    }
    while (
      state.sellTier < ATH_SELL_THRESHOLDS.length &&
      gainAboveCycleAth >= ATH_SELL_THRESHOLDS[state.sellTier] - THRESHOLD_EPS &&
      equities > 0.01
    ) {
      const isLast = state.sellTier === ATH_SELL_THRESHOLDS.length - 1;
      const sellAmt = isLast
        ? equities
        : Math.min(equities, state.sellCycleStartInvested * ATH_SELL_FRACTIONS[state.sellTier]);
      const pctLabel = Math.round(ATH_SELL_THRESHOLDS[state.sellTier] * 100);
      const gainPct = (gainAboveCycleAth * 100).toFixed(1);
      const next = executePortfolioTrade(
        { equities, undeployedCash },
        {
          type: 'sell',
          amount: sellAmt,
          reason: `${refLabel} Take-Profit (+${pctLabel}%)`,
          detail: `${indexLabel} ${formatIndexNum(close)} vs Prior ${indexLabel} ${refLabel} ${formatIndexNum(state.cycleAth)} (${state.cycleAthDate}) — +${gainPct}%, crossed +${pctLabel}%`,
        },
        onTrade,
      );
      equities = next.equities;
      undeployedCash = next.undeployedCash;
      state.sellTier += 1;
    }
    if (state.sellTier >= ATH_SELL_THRESHOLDS.length || equities <= 0.01) {
      equities = 0;
      state.buyTier = 0;
      state.buyCycleStartCash = 0;
      state.sellTier = 0;
      state.sellCycleStartInvested = 0;
      state.cycleAth = ath;
      state.cycleAthDate = athDate;
    }
  }

  return { equities, undeployedCash, state };
}

interface StepMonthContext {
  monthOffset: number;
  point: MonthlyPoint;
  localPeakSp500: number;
  triggerLocalPeak: number;
  triggerLocalPeakDate: string;
  equities: number;
  cashReserve: number;
  undeployedCash: number;
  accountBalances: Record<AccountType, number>;
  nonRegAcb: number;
  ytdTaxableIncomeReal: number;
  ytdNonRegInterestNominal: number;
  ytdNonRegDividendsNominal: number;
  ytdNonRegRealizedCapGainsNominal: number;
  realPeak: number;
  spendingScale: number;
  tranchesTriggered: number;
  reentryMonthsRemaining: number;
  reentrySpreadRemaining: number;
  reentrySpreadWaitMonths: number;
  drawdownExitArmed: boolean;
  hasReentered: boolean;
  dipBuyAthSellState: DipBuyAthSellState;
  params: SimulationParams;
  nasdaqLookup?: NasdaqLookup;
  onTrade?: TradeCallback;
  income?: IncomeAccumulator;
}

interface StepMonthOutput {
  equities: number;
  cashReserve: number;
  undeployedCash: number;
  accountBalances: Record<AccountType, number>;
  nonRegAcb: number;
  ytdTaxableIncomeReal: number;
  ytdNonRegInterestNominal: number;
  ytdNonRegDividendsNominal: number;
  ytdNonRegRealizedCapGainsNominal: number;
  realPeak: number;
  localPeakSp500: number;
  triggerLocalPeak: number;
  triggerLocalPeakDate: string;
  spendingScale: number;
  tranchesTriggered: number;
  reentryMonthsRemaining: number;
  reentrySpreadRemaining: number;
  reentrySpreadWaitMonths: number;
  drawdownExitArmed: boolean;
  hasReentered: boolean;
  dipBuyAthSellState: DipBuyAthSellState;
  snapshot: MonthlySnapshot;
  depleted: boolean;
}

function applyScheduledDcaStep(
  params: SimulationParams,
  elapsedOffset: number,
  targetEqWeight: number,
  equities: number,
  undeployedCash: number,
  onTrade?: TradeCallback,
): { equities: number; undeployedCash: number } {
  const stepInterval = Math.max(1, Math.min(12, Math.round(params.dcaStepMonths)));
  if (
    elapsedOffset < 1 ||
    elapsedOffset > params.dcaMonths ||
    (elapsedOffset % stepInterval !== 0 && elapsedOffset !== params.dcaMonths)
  ) {
    return { equities, undeployedCash };
  }
  const investable = equities + undeployedCash;
  const gap = investable * targetEqWeight - equities;
  if (Math.abs(gap) <= 0.01) {
    return { equities, undeployedCash };
  }
  const remainingSteps =
    elapsedOffset >= params.dcaMonths
      ? 1
      : Math.floor(params.dcaMonths / stepInterval) -
        Math.floor(elapsedOffset / stepInterval) +
        (params.dcaMonths % stepInterval !== 0 ? 1 : 0) +
        1;
  const step = remainingSteps <= 1 ? gap : gap / remainingSteps;
  const totalSteps =
    Math.floor(params.dcaMonths / stepInterval) +
    (params.dcaMonths % stepInterval !== 0 ? 1 : 0);
  const stepNum =
    elapsedOffset >= params.dcaMonths
      ? totalSteps
      : Math.floor(elapsedOffset / stepInterval);
  const detail =
    stepInterval === 1
      ? `Scheduled month ${Math.min(elapsedOffset, params.dcaMonths)}/${params.dcaMonths}`
      : `Scheduled step ${stepNum}/${totalSteps} (mo ${elapsedOffset}/${params.dcaMonths}, every ${stepInterval}m)`;

  if (step > 0) {
    const buyAmt = Math.min(undeployedCash, step);
    const next = executePortfolioTrade(
      { equities, undeployedCash },
      { type: 'buy', amount: buyAmt, reason: 'DCA Tranche', detail },
      onTrade,
    );
    equities = next.equities;
    undeployedCash = next.undeployedCash;
  } else {
    const sellAmt = Math.min(equities, -step);
    const next = executePortfolioTrade(
      { equities, undeployedCash },
      { type: 'sell', amount: sellAmt, reason: 'DCA Trim', detail },
      onTrade,
    );
    equities = next.equities;
    undeployedCash = next.undeployedCash;
  }
  return { equities, undeployedCash };
}

function applyMonthlyDeployment(
  params: SimulationParams,
  monthOffset: number,
  localDrawdown: number,
  equities: number,
  undeployedCash: number,
  tranchesTriggered: number,
  reentryRemaining: number,
  hasReentered: boolean,
  onTrade?: TradeCallback,
): { equities: number; undeployedCash: number; tranchesTriggered: number } {
  if (
    reentryRemaining !== 0 ||
    params.marketTimingStrategy === 'dip_buy_ath_sell' ||
    params.deploymentStrategy === 'all_cash'
  ) {
    return { equities, undeployedCash, tranchesTriggered };
  }

  const waitMonths = getEffectiveInitialWaitMonths(params);
  if (waitMonths > 0) {
    if (monthOffset < waitMonths) {
      return { equities, undeployedCash, tranchesTriggered };
    }
    if (monthOffset === waitMonths) {
      if (!hasReentered) {
        const investable = equities + undeployedCash;
        const targetEqWeight = Math.max(0, Math.min(1, params.equityTargetPct));
        const targetPctLabel = Math.round(targetEqWeight * 100);
        if (params.deploymentStrategy === 'lump_sum') {
          const diff = investable * targetEqWeight - equities;
          if (Math.abs(diff) > 0.01) {
            if (diff > 0) {
              const buyAmt = Math.min(undeployedCash, diff);
              const next = executePortfolioTrade(
                { equities, undeployedCash },
                { type: 'buy', amount: buyAmt, reason: 'Initial Lump Sum', detail: `After ${waitMonths}m wait → Target ${targetPctLabel}% equities` },
                onTrade,
              );
              equities = next.equities;
              undeployedCash = next.undeployedCash;
            } else {
              const sellAmt = Math.min(equities, -diff);
              const next = executePortfolioTrade(
                { equities, undeployedCash },
                { type: 'sell', amount: sellAmt, reason: 'Initial Trim to Target', detail: `After ${waitMonths}m wait → Target ${targetPctLabel}% equities` },
                onTrade,
              );
              equities = next.equities;
              undeployedCash = next.undeployedCash;
            }
          }
        } else {
          const day1EqWeight = Math.max(0, Math.min(1, params.day1EquityPct));
          const day1PctLabel = Math.round(day1EqWeight * 100);
          const diff = investable * day1EqWeight - equities;
          if (Math.abs(diff) > 0.01) {
            if (diff > 0) {
              const buyAmt = Math.min(undeployedCash, diff);
              const next = executePortfolioTrade(
                { equities, undeployedCash },
                { type: 'buy', amount: buyAmt, reason: 'Initial Equity Allocation', detail: `After ${waitMonths}m wait → ${day1PctLabel}% initial (Target ${targetPctLabel}%)` },
                onTrade,
              );
              equities = next.equities;
              undeployedCash = next.undeployedCash;
            } else {
              const sellAmt = Math.min(equities, -diff);
              const next = executePortfolioTrade(
                { equities, undeployedCash },
                { type: 'sell', amount: sellAmt, reason: 'Initial Trim to Allocation', detail: `After ${waitMonths}m wait → ${day1PctLabel}% initial (Target ${targetPctLabel}%)` },
                onTrade,
              );
              equities = next.equities;
              undeployedCash = next.undeployedCash;
            }
          }
        }
      }
      return { equities, undeployedCash, tranchesTriggered };
    }
  }

  if (
    params.deploymentStrategy === 'lump_sum' ||
    params.deploymentStrategy === 'glidepath'
  ) {
    return { equities, undeployedCash, tranchesTriggered };
  }

  const elapsedOffset = monthOffset - waitMonths;
  const targetEqWeight = Math.max(0, Math.min(1, params.equityTargetPct));

  if (params.deploymentStrategy === 'dca') {
    const stepped = applyScheduledDcaStep(
      params,
      elapsedOffset,
      targetEqWeight,
      equities,
      undeployedCash,
      onTrade,
    );
    equities = stepped.equities;
    undeployedCash = stepped.undeployedCash;
  } else if (params.deploymentStrategy === 'drawdown_tranches') {
    const thresholds = [-0.1, -0.2, -0.3];
    while (
      tranchesTriggered < thresholds.length &&
      localDrawdown <= thresholds[tranchesTriggered] &&
      undeployedCash > 0.01
    ) {
      const investable = equities + undeployedCash;
      const gap = investable * targetEqWeight - equities;
      if (gap <= 0.01) break;
      const remainingTranches = thresholds.length - tranchesTriggered;
      const accelAmt = Math.min(undeployedCash, gap / remainingTranches);
      if (accelAmt > 0.01) {
        const pctLabel = Math.round(Math.abs(thresholds[tranchesTriggered]) * 100);
        const ddPct = (localDrawdown * 100).toFixed(1);
        const next = executePortfolioTrade(
          { equities, undeployedCash },
          {
            type: 'buy',
            amount: accelAmt,
            reason: `Dip Accel (-${pctLabel}%)`,
            detail: `Local DD ${ddPct}% crossed -${pctLabel}% trigger`,
          },
          onTrade,
        );
        equities = next.equities;
        undeployedCash = next.undeployedCash;
      }
      tranchesTriggered += 1;
    }
    const stepped = applyScheduledDcaStep(
      params,
      elapsedOffset,
      targetEqWeight,
      equities,
      undeployedCash,
      onTrade,
    );
    equities = stepped.equities;
    undeployedCash = stepped.undeployedCash;
  }

  return { equities, undeployedCash, tranchesTriggered };
}

interface IncomeAccumulator {
  dividendsTotal: number;
  dividendsNonReg: number;
  interest: number;
}

function createIncomeAccumulator(): IncomeAccumulator {
  return { dividendsTotal: 0, dividendsNonReg: 0, interest: 0 };
}

function makeStubRecorder(
  transactions: TradeTransaction[],
  date: string,
  ym: string,
  close: number,
  cpiFactor: number,
  accountBalances: Record<AccountType, number>,
  cashReserve: number,
): TradeCallback {
  return (type, amountNominal, reason, detail, equitiesAfter, cashAfter) => {
    if (amountNominal <= 0.01) return;
    transactions.push({
      type,
      date,
      ym,
      amountNominal,
      amountReal: amountNominal / cpiFactor,
      equitiesNominal: equitiesAfter,
      cashNominal: cashAfter,
      equitiesReal: equitiesAfter / cpiFactor,
      cashReal: cashAfter / cpiFactor,
      sp500Close: close,
      reason,
      remainingAccounts: getRemainingAccountBalances(
        accountBalances,
        cashReserve,
        cpiFactor,
      ),
      ...(detail ? { detail } : {}),
    });
  };
}

function flushIncomeEvents(
  income: IncomeAccumulator | undefined,
  onTrade: TradeCallback | undefined,
  equities: number,
  undeployedCash: number,
  partialYear: boolean,
): void {
  if (!income) return;
  const suffix = partialYear ? ' (Partial Year)' : '';
  if (onTrade && income.dividendsTotal > 0.01) {
    onTrade(
      'dividend',
      income.dividendsTotal,
      `${partialYear ? 'Dividends' : 'Annual Dividends'}${suffix}`,
      'Non-Reg (taxable) + TFSA/RRSP (tax-free) dividends, automatically reinvested',
      equities,
      undeployedCash,
    );
  }
  if (onTrade && income.interest > 0.01) {
    onTrade(
      'interest',
      income.interest,
      `${partialYear ? 'Cash Interest' : 'Annual Cash Interest'}${suffix}`,
      'Interest earned on the cash reserve and undeployed cash (reinvested into cash)',
      equities,
      undeployedCash,
    );
  }
  income.dividendsTotal = 0;
  income.dividendsNonReg = 0;
  income.interest = 0;
}

function applyMonthlyCashflowsAndRebalance(input: {
  income?: IncomeAccumulator;
  params: SimulationParams;
  monthOffset: number;
  ym: string;
  close: number;
  localDrawdown: number;
  equities: number;
  cashReserve: number;
  undeployedCash: number;
  accountBalances: Record<AccountType, number>;
  nonRegAcb: number;
  ytdTaxableIncomeReal: number;
  ytdNonRegInterestNominal: number;
  ytdNonRegDividendsNominal: number;
  ytdNonRegRealizedCapGainsNominal: number;
  realPeak: number;
  spendingScale: number;
  canRebalance: boolean;
  onTrade?: TradeCallback;
}): {
  equities: number;
  cashReserve: number;
  undeployedCash: number;
  accountBalances: Record<AccountType, number>;
  nonRegAcb: number;
  ytdTaxableIncomeReal: number;
  ytdNonRegInterestNominal: number;
  ytdNonRegDividendsNominal: number;
  ytdNonRegRealizedCapGainsNominal: number;
  realPeak: number;
  spendingScale: number;
  snapshot: MonthlySnapshot;
  depleted: boolean;
} {
  const {
    params,
    monthOffset,
    ym,
    close,
    localDrawdown,
    canRebalance,
    onTrade: recordTrade,
    income,
  } = input;
  let {
    equities,
    cashReserve,
    undeployedCash,
    nonRegAcb,
    ytdTaxableIncomeReal,
    ytdNonRegInterestNominal,
    ytdNonRegDividendsNominal,
    ytdNonRegRealizedCapGainsNominal,
    realPeak,
    spendingScale,
  } = input;
  let accountBalances = { ...input.accountBalances };

  // Reset annual YTD taxable income & investment income at the start of each 12-month retirement year
  if (monthOffset % 12 === 1) {
    ytdTaxableIncomeReal = 0;
    ytdNonRegInterestNominal = 0;
    ytdNonRegDividendsNominal = 0;
    ytdNonRegRealizedCapGainsNominal = 0;
  }

  // 3. Inflation factor & monthly spending need
  const cpiFactor = Math.pow(1 + params.inflationRate, monthOffset / 12);
  const yearNumber = Math.ceil(monthOffset / 12);
  const onTrade: TradeCallback | undefined = recordTrade
    ? (type, amount, reason, detail, equitiesAfter, cashAfter, extra) =>
        recordTrade(type, amount, reason, detail, equitiesAfter, cashAfter, {
          remainingAccounts: getRemainingAccountBalances(
            accountBalances,
            cashReserve,
            cpiFactor,
          ),
          ...(extra ?? {}),
        })
    : undefined;

  // Guardrails adjustment at the start of each retirement year (after Year 1)
  if (
    (params.withdrawalStrategy === 'guardrails' ||
      params.withdrawalStrategy === 'cash_bucket_guardrails') &&
    monthOffset > 12 &&
    monthOffset % 12 === 1
  ) {
    const currentRealTotal = (equities + cashReserve + undeployedCash) / cpiFactor;
    const startingRealTotal = getStartingInvestableCad(params) + params.cashReserveCad;
    if (currentRealTotal < startingRealTotal * 0.8) {
      spendingScale = Math.max(1 - params.guardrailCutPct, 0.7);
    } else if (currentRealTotal > startingRealTotal * 1.15) {
      spendingScale = 1.05;
    } else {
      spendingScale = 1.0;
    }
  }

  const grossSpendNominal = (params.annualSpendingCad / 12) * cpiFactor * spendingScale;
  const cppOasOffsetNominal =
    yearNumber >= params.cppOasStartYear
      ? (params.cppOasAnnualCad / 12) * cpiFactor
      : 0;
  const otherIncomeOffsetNominal =
    yearNumber >= params.otherIncomeStartYear
      ? (params.otherIncomeAnnualCad / 12) * cpiFactor
      : 0;
  const totalPensionOffsetNominal = cppOasOffsetNominal + otherIncomeOffsetNominal;
  // CPP/OAS and Other Income (DB/pension) are 100% taxable ordinary income filling bottom brackets
  ytdTaxableIncomeReal += totalPensionOffsetNominal / cpiFactor;
  const netNeededNominal = Math.max(0, grossSpendNominal - totalPensionOffsetNominal);

  // 4. Determine funding source
  let fundingSource: FundingSource = netNeededNominal === 0 ? 'cpp_oas' : 'portfolio';
  let withdrawnNominal = netNeededNominal;
  let depleted = false;
  const withdrawalItems: WithdrawalAccountItem[] = [];

  const drawFromInvestable = (netAmountNominal: number): number => {
    const available = equities + undeployedCash;
    if (available <= 0.01 || netAmountNominal <= 0.01) return 0;

    const eqShare = equities / available;
    let remainingNetReal = netAmountNominal / cpiFactor;
    let totalNetDelivered = 0;

    for (const acct of params.withdrawalOrder) {
      if (remainingNetReal <= 0.01 / cpiFactor) break;
      const balNominal = accountBalances[acct];
      if (balNominal <= 0.01) continue;

      const balReal = balNominal / cpiFactor;
      const gainRatio =
        acct === 'non_reg' && balNominal > 0.01
          ? Math.max(0, 1 - nonRegAcb / balNominal)
          : 0;
      const inclusionRate = getAccountInclusionRate(acct, gainRatio);
      const solved = solveGrossWithdrawal({
        targetNetReal: remainingNetReal,
        maxGrossReal: balReal,
        ytdTaxableIncomeReal,
        inclusionRate,
        province: params.province,
        filingStatus: params.filingStatus,
      });

      const grossTakenNominal = Math.min(balNominal, solved.grossReal * cpiFactor);
      const netDeliveredNominal = solved.netReal * cpiFactor;

      if (acct === 'non_reg' && balNominal > 0.01) {
        nonRegAcb *= Math.max(0, 1 - grossTakenNominal / balNominal);
      }
      ytdTaxableIncomeReal += solved.taxableAddedReal;
      totalNetDelivered += netDeliveredNominal;
      remainingNetReal = Math.max(0, remainingNetReal - solved.netReal);

      if (grossTakenNominal > 0.01) {
        const eqSoldNominal = Math.min(equities, grossTakenNominal * eqShare);
        if (eqSoldNominal > 0.01) {
          const acctLabel = formatAccountLabel(acct);
          const next = executePortfolioTrade(
            { equities, undeployedCash },
            {
              type: 'sell',
              amount: eqSoldNominal,
              reason: `Sell for Expense (${acctLabel})`,
              detail: `Sold equities in ${acctLabel} to fund monthly expense withdrawal`,
            },
            onTrade,
            'expense_sell',
          );
          equities = next.equities;
          undeployedCash = next.undeployedCash;
        }
        const expenseDebit = generatePortfolioCashDebitCommand(
          grossTakenNominal,
          'expense_withdrawal',
        );
        if (expenseDebit) {
          undeployedCash = applyPortfolioCashDebitCommand(
            { equities, undeployedCash },
            expenseDebit,
          ).undeployedCash;
        }
        accountBalances = applyAccountBalanceCommands(
          accountBalances,
          generateAccountBalanceCommands(
            [{ account: acct, amount: grossTakenNominal }],
            'withdrawal',
          ),
        );
        withdrawalItems.push({
          account: acct,
          grossNominal: grossTakenNominal,
          grossReal: grossTakenNominal / cpiFactor,
          netNominal: netDeliveredNominal,
          netReal: netDeliveredNominal / cpiFactor,
        });
      }
    }

    return totalNetDelivered;
  };

  if (netNeededNominal > 0) {
    let preferCashReserve = false;

    if (params.cashReserveMode === 'spend_first') {
      preferCashReserve = cashReserve > 0.01;
    } else if (
      params.withdrawalStrategy === 'cash_bucket' ||
      params.withdrawalStrategy === 'cash_bucket_guardrails'
    ) {
      // Volatility shield: draw from cash bucket when S&P 500 is down beyond threshold
      preferCashReserve =
        cashReserve > 0.01 && localDrawdown <= params.bucketDrawdownThreshold;
    }

    if (preferCashReserve && cashReserve > 0.01) {
      const fromCash = Math.min(cashReserve, netNeededNominal);
      const reserveDebit = generateCashReserveDebitCommand(fromCash, 'expense_withdrawal');
      if (reserveDebit) {
        cashReserve = applyCashReserveDebitCommand(cashReserve, reserveDebit);
      }
      if (fromCash > 0.01) {
        withdrawalItems.push({
          account: 'cash_reserve',
          grossNominal: fromCash,
          grossReal: fromCash / cpiFactor,
          netNominal: fromCash,
          netReal: fromCash / cpiFactor,
        });
      }
      const remainder = netNeededNominal - fromCash;
      if (remainder > 0.01) {
        const fromPort = drawFromInvestable(remainder);
        withdrawnNominal = fromCash + fromPort;
        fundingSource = fromPort > 0.01 ? 'mixed' : 'cash_reserve';
        if (withdrawnNominal + 1 < netNeededNominal) {
          depleted = true;
          fundingSource = 'depleted';
        }
      } else {
        withdrawnNominal = fromCash;
        fundingSource = 'cash_reserve';
      }
    } else {
      const fromPort = drawFromInvestable(netNeededNominal);
      const remainder = netNeededNominal - fromPort;
      if (remainder > 0.01) {
        if (cashReserve > 0.01) {
          const fromCash = Math.min(cashReserve, remainder);
          const reserveDebit = generateCashReserveDebitCommand(fromCash, 'expense_withdrawal');
          if (reserveDebit) {
            cashReserve = applyCashReserveDebitCommand(cashReserve, reserveDebit);
          }
          if (fromCash > 0.01) {
            withdrawalItems.push({
              account: 'cash_reserve',
              grossNominal: fromCash,
              grossReal: fromCash / cpiFactor,
              netNominal: fromCash,
              netReal: fromCash / cpiFactor,
            });
          }
          withdrawnNominal = fromPort + fromCash;
          fundingSource = fromPort > 0.01 ? 'mixed' : 'cash_reserve';
          if (withdrawnNominal + 1 < netNeededNominal) {
            depleted = true;
            fundingSource = 'depleted';
          }
        } else {
          withdrawnNominal = fromPort;
          depleted = true;
          fundingSource = 'depleted';
        }
      } else {
        withdrawnNominal = fromPort;
        fundingSource = 'portfolio';
      }
    }
  }

  if (onTrade && withdrawalItems.length > 0) {
    const totalGrossNominal = withdrawalItems.reduce(
      (sum, item) => sum + item.grossNominal,
      0,
    );
    onTrade(
      'withdrawal',
      totalGrossNominal,
      'Expense Withdrawal',
      undefined,
      equities,
      undeployedCash,
      {
        withdrawalBreakdown: withdrawalItems,
        remainingAccounts: {
          nonRegNominal: accountBalances.non_reg,
          tfsaNominal: accountBalances.tfsa,
          rrspNominal: accountBalances.rrsp,
          cashReserveNominal: cashReserve,
          nonRegReal: accountBalances.non_reg / cpiFactor,
          tfsaReal: accountBalances.tfsa / cpiFactor,
          rrspReal: accountBalances.rrsp / cpiFactor,
          cashReserveReal: cashReserve / cpiFactor,
        },
      },
    );
  }

  // 5. Optional Cash Reserve Refill when market is healthy (Dynamic Bucket mode)
  const targetCashReal = params.cashReserveCad;
  const targetCashNominal = targetCashReal * cpiFactor;
  const shouldAutoRefill =
    params.cashReserveMode === 'dynamic_bucket' &&
    (params.withdrawalStrategy === 'cash_bucket' ||
      params.withdrawalStrategy === 'cash_bucket_guardrails') &&
    localDrawdown >= -0.03 &&
    cashReserve < targetCashNominal;

  if (shouldAutoRefill && equities + undeployedCash > 1) {
    const shortfall = Math.max(0, targetCashNominal - cashReserve);
    const maxRefillStep = Math.min(shortfall, targetCashNominal * (1 / 36));
    const available = equities + undeployedCash;
    const refillAmount = Math.min(maxRefillStep, available * 0.25);
    const command = generateCashReserveRefillCommand(refillAmount);
    if (command && refillAmount > 1) {
      const afterRefill = applyCashReserveRefillCommand(
        { equities, undeployedCash, cashReserve },
        command,
      );
      equities = afterRefill.equities;
      undeployedCash = afterRefill.undeployedCash;
      cashReserve = afterRefill.cashReserve;
      const ratio = available > 0 ? refillAmount / available : 0;
      const refillScale = Math.max(0, 1 - ratio);
      accountBalances = scaleAccountBalances(accountBalances, refillScale);
      nonRegAcb *= refillScale;
      if (onTrade) {
        onTrade(
          'sell',
          refillAmount,
          'Refill Cash Reserve',
          'Market recovered: moved investments into the cash reserve',
          equities,
          undeployedCash,
        );
      }
    }
  }

  // 6. Rebalancing (between Equities and Portfolio Cash)
  const targetEqWeight = getTargetEquityWeight(params, monthOffset);
  const investableActive = equities + undeployedCash;
  if (canRebalance && investableActive > 1) {
    const glidepathTotalMonths = Math.max(1, Math.round(params.glidepathYears * 12));
    const glidepathInterval = Math.max(1, Math.round(params.glidepathStepMonths));
    const glidepathElapsed = monthOffset - getEffectiveInitialWaitMonths(params);
    const doGlidepathStep =
      params.deploymentStrategy === 'glidepath' &&
      params.marketTimingStrategy !== 'dip_buy_ath_sell' &&
      glidepathElapsed >= 1 &&
      glidepathElapsed <= glidepathTotalMonths &&
      (glidepathElapsed % glidepathInterval === 0 ||
        glidepathElapsed === glidepathTotalMonths);

    const doRebalance =
      doGlidepathStep ||
      (params.rebalanceMode === 'annual' && monthOffset % 12 === 0) ||
      (params.rebalanceMode === 'threshold' &&
        Math.abs(equities / investableActive - targetEqWeight) > 0.05);

    if (doRebalance) {
      const rebalanced = rebalancePortfolio(equities, undeployedCash, targetEqWeight);
      const rebDiff = rebalanced.equities - equities;
      const tradeBalances = Math.abs(rebDiff) > 0.01
        ? executePortfolioTrade(
            { equities, undeployedCash },
            {
              type: rebDiff > 0 ? 'buy' : 'sell',
              amount: Math.abs(rebDiff),
              reason: doGlidepathStep
                ? 'Glidepath Step'
                : params.rebalanceMode === 'annual'
                  ? 'Annual Rebalance'
                  : 'Threshold Rebalance',
              detail: `Rebalance to ${Math.round(targetEqWeight * 100)}% equities`,
            },
            onTrade,
          )
        : rebalanced;
      if (rebalanced.equities < equities - 0.01) {
        const gainInfo = recordNonRegRealizedGain(
          equities - rebalanced.equities,
          accountBalances,
          nonRegAcb,
          investableActive,
        );
        ytdNonRegRealizedCapGainsNominal += gainInfo.realizedGain;
        nonRegAcb = gainInfo.nextNonRegAcb;
      }
      equities = tradeBalances.equities;
      undeployedCash = tradeBalances.undeployedCash;
    }
  }

  // 7. Annual Non-Reg Tax Settlement (interest, dividends, and realized capital gains)
  if (monthOffset % 12 === 0) {
    flushIncomeEvents(income, onTrade, equities, undeployedCash, false);
    const interestReal = ytdNonRegInterestNominal / cpiFactor;
    const dividendsReal = ytdNonRegDividendsNominal / cpiFactor;
    const capGainsReal = ytdNonRegRealizedCapGainsNominal / cpiFactor;
    const taxableAddedReal = interestReal + dividendsReal + capGainsReal * 0.5;

    if (taxableAddedReal > 0.01) {
      const taxBeforeReal = calculateCanadianTax(
        ytdTaxableIncomeReal,
        params.province,
        params.filingStatus,
      );
      const taxAfterReal = calculateCanadianTax(
        ytdTaxableIncomeReal + taxableAddedReal,
        params.province,
        params.filingStatus,
      );
      const annualTaxReal = Math.max(0, taxAfterReal - taxBeforeReal);
      const annualTaxNominal = annualTaxReal * cpiFactor;
      ytdTaxableIncomeReal += taxableAddedReal;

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
            );
            equities = next.equities;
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
          generateAccountBalanceCommands(
            [{ account: 'non_reg', amount: fromNonReg }],
            'tax',
          ),
        );

        if (onTrade) {
          onTrade(
            'tax',
            annualTaxNominal,
            'Annual Non-Reg Tax',
            undefined,
            equities,
            undeployedCash,
            {
              taxBreakdown: {
                interestNominal: ytdNonRegInterestNominal,
                interestReal,
                dividendsNominal: ytdNonRegDividendsNominal,
                dividendsReal,
                realizedCapGainsNominal: ytdNonRegRealizedCapGainsNominal,
                realizedCapGainsReal: capGainsReal,
                taxPaidNominal: annualTaxNominal,
                taxPaidReal: annualTaxReal,
              },
              remainingAccounts: {
                nonRegNominal: accountBalances.non_reg,
                tfsaNominal: accountBalances.tfsa,
                rrspNominal: accountBalances.rrsp,
                cashReserveNominal: cashReserve,
                nonRegReal: accountBalances.non_reg / cpiFactor,
                tfsaReal: accountBalances.tfsa / cpiFactor,
                rrspReal: accountBalances.rrsp / cpiFactor,
                cashReserveReal: cashReserve / cpiFactor,
              },
            },
          );
        }
      }
    }
  }

  const totalNominal = equities + cashReserve + undeployedCash;
  const totalReal = totalNominal / cpiFactor;
  if (totalReal > realPeak) {
    realPeak = totalReal;
  }
  const portfolioRealDrawdown = realPeak > 0 ? totalReal / realPeak - 1 : 0;

  if (totalNominal <= 1 && !depleted) {
    depleted = true;
    fundingSource = 'depleted';
  }

  const annualExpenseNominal = grossSpendNominal * 12;
  const snapshot: MonthlySnapshot = {
    monthIndex: monthOffset,
    yearNumber,
    ym,
    equitiesNominal: equities,
    cashReserveNominal: cashReserve,
    undeployedCashNominal: undeployedCash,
    totalNominal,
    nonRegNominal: accountBalances.non_reg,
    tfsaNominal: accountBalances.tfsa,
    rrspNominal: accountBalances.rrsp,
    annualExpenseNominal,
    equitiesReal: equities / cpiFactor,
    cashReserveReal: cashReserve / cpiFactor,
    undeployedCashReal: undeployedCash / cpiFactor,
    totalReal,
    nonRegReal: accountBalances.non_reg / cpiFactor,
    tfsaReal: accountBalances.tfsa / cpiFactor,
    rrspReal: accountBalances.rrsp / cpiFactor,
    annualExpenseReal: annualExpenseNominal / cpiFactor,
    withdrawalNominal: withdrawnNominal,
    withdrawalReal: withdrawnNominal / cpiFactor,
    fundingSource,
    sp500Close: close,
    sp500Drawdown: localDrawdown,
    portfolioRealDrawdown,
  };

  return {
    equities,
    cashReserve,
    undeployedCash,
    accountBalances,
    nonRegAcb,
    ytdTaxableIncomeReal,
    ytdNonRegInterestNominal,
    ytdNonRegDividendsNominal,
    ytdNonRegRealizedCapGainsNominal,
    realPeak,
    spendingScale,
    snapshot,
    depleted,
  };
}

function getInitialPortfolioAdjustment(params: SimulationParams): {
  equities: number;
  undeployedCash: number;
  cashReserve: number;
  trade?: {
    type: 'buy' | 'sell' | 'wait';
    amountNominal: number;
    reason: string;
    detail: string;
  };
} {
  const investable = getStartingInvestableCad(params);
  const currentEqWeight = Math.max(0, Math.min(1, params.currentEquityPct));
  const startEquities = investable * currentEqWeight;
  const startCash = investable - startEquities;

  if (
    params.marketTimingStrategy === 'dip_buy_ath_sell' ||
    params.deploymentStrategy === 'all_cash'
  ) {
    return {
      equities: startEquities,
      undeployedCash: startCash,
      cashReserve: params.cashReserveCad,
    };
  }

  const waitMonths = getEffectiveInitialWaitMonths(params);
  if (waitMonths > 0) {
    return {
      equities: startEquities,
      undeployedCash: startCash,
      cashReserve: params.cashReserveCad,
      trade: {
        type: 'wait',
        amountNominal: 0,
        reason: 'Initial Wait Period',
        detail: `Waiting ${waitMonths} ${waitMonths === 1 ? 'mo' : 'mos'} before first allocation`,
      },
    };
  }

  const currentPctLabel = Math.round(currentEqWeight * 100);
  const targetEqWeight = Math.max(0, Math.min(1, params.equityTargetPct));
  const targetPctLabel = Math.round(targetEqWeight * 100);

  if (params.deploymentStrategy === 'lump_sum') {
    const targetEquities = investable * targetEqWeight;
    const diff = targetEquities - startEquities;
    const command = generatePortfolioTradeCommand({
      type: diff > 0 ? 'buy' : 'sell',
      amount: Math.abs(diff),
      reason: diff > 0 ? 'Initial Lump Sum' : 'Initial Trim to Target',
      detail: `Current ${currentPctLabel}% → Target ${targetPctLabel}% equities`,
    });
    const applied = command
      ? applyPortfolioTradeCommand(
          { equities: startEquities, undeployedCash: startCash },
          command,
        )
      : { balances: { equities: startEquities, undeployedCash: startCash }, appliedAmount: 0 };
    return {
      equities: applied.balances.equities,
      undeployedCash: applied.balances.undeployedCash,
      cashReserve: params.cashReserveCad,
      ...(applied.appliedAmount > 0.01
        ? {
            trade: {
              type: diff > 0 ? 'buy' : 'sell',
              amountNominal: applied.appliedAmount,
              reason: diff > 0 ? 'Initial Lump Sum' : 'Initial Trim to Target',
              detail: `Current ${currentPctLabel}% → Target ${targetPctLabel}% equities`,
            },
          }
        : {}),
    };
  }

  // dca, drawdown_tranches, glidepath: adjust from Current Allocation to Day 1 Equity Allocation
  const day1EqWeight = Math.max(0, Math.min(1, params.day1EquityPct));
  const day1PctLabel = Math.round(day1EqWeight * 100);
  const day1Equities = investable * day1EqWeight;
  const diff = day1Equities - startEquities;
  const command = generatePortfolioTradeCommand({
    type: diff > 0 ? 'buy' : 'sell',
    amount: Math.abs(diff),
    reason: diff > 0 ? 'Day 1 Equity Allocation' : 'Day 1 Trim to Allocation',
    detail: `Current ${currentPctLabel}% → Day 1 ${day1PctLabel}% (Target ${targetPctLabel}%)`,
  });
  const applied = command
    ? applyPortfolioTradeCommand(
        { equities: startEquities, undeployedCash: startCash },
        command,
      )
    : { balances: { equities: startEquities, undeployedCash: startCash }, appliedAmount: 0 };

  return {
    equities: applied.balances.equities,
    undeployedCash: applied.balances.undeployedCash,
    cashReserve: params.cashReserveCad,
    ...(applied.appliedAmount > 0.01
      ? {
          trade: {
            type: diff > 0 ? 'buy' : 'sell',
            amountNominal: applied.appliedAmount,
            reason: diff > 0 ? 'Day 1 Equity Allocation' : 'Day 1 Trim to Allocation',
            detail: `Current ${currentPctLabel}% → Day 1 ${day1PctLabel}% (Target ${targetPctLabel}%)`,
          },
        }
      : {}),
  };
}

function stepSingleMonth(ctx: StepMonthContext): StepMonthOutput {
  const {
    params,
    point,
    monthOffset,
    nasdaqLookup,
    onTrade: recordTrade,
  } = ctx;
  let {
    equities,
    cashReserve,
    undeployedCash,
    accountBalances,
    nonRegAcb,
    ytdTaxableIncomeReal,
    ytdNonRegInterestNominal,
    ytdNonRegDividendsNominal,
    ytdNonRegRealizedCapGainsNominal,
    realPeak,
    localPeakSp500,
    triggerLocalPeak,
    triggerLocalPeakDate,
    spendingScale,
    tranchesTriggered,
    reentryMonthsRemaining,
    reentrySpreadRemaining,
    reentrySpreadWaitMonths,
    drawdownExitArmed,
    hasReentered,
    dipBuyAthSellState,
  } = ctx;
  const transactionCpiFactor = Math.pow(1 + params.inflationRate, monthOffset / 12);
  const onTrade: TradeCallback | undefined = recordTrade
    ? (type, amount, reason, detail, equitiesAfter, cashAfter, extra) =>
        recordTrade(type, amount, reason, detail, equitiesAfter, cashAfter, {
          remainingAccounts: getRemainingAccountBalances(
            accountBalances,
            cashReserve,
            transactionCpiFactor,
          ),
          ...(extra ?? {}),
        })
    : undefined;

  if (point.close > localPeakSp500) {
    localPeakSp500 = point.close;
  }
  const localDrawdown = localPeakSp500 > 0 ? point.close / localPeakSp500 - 1 : 0;

  // 1. Apply monthly investment returns (blended S&P 500 + NASDAQ total return proxies)
  const monthlyDivFactor = Math.pow(1 + Math.max(0, params.dividendYield), 1 / 12);
  const monthlyNdxDivFactor = Math.pow(
    1 + Math.max(0, params.nasdaqDividendYield),
    1 / 12,
  );
  const monthlyMerFactor = 1 - Math.max(0, params.mer) / 12;
  const spEquityReturn =
    (1 + point.priceReturn) * monthlyDivFactor * monthlyMerFactor - 1;
  const ndxPoint = nasdaqLookup?.monthlyByYm.get(point.ym);
  const ndxWeight = Math.max(0, Math.min(1, params.nasdaqEquityPct));
  const monthlyEquityReturn =
    ndxWeight > 0 && ndxPoint
      ? (1 - ndxWeight) * spEquityReturn +
        ndxWeight *
          ((1 + ndxPoint.priceReturn) * monthlyNdxDivFactor * monthlyMerFactor - 1)
      : spEquityReturn;
  const monthlyCashReturn = Math.pow(1 + Math.max(0, params.cashYield), 1 / 12) - 1;

  const prevInvestable = equities + undeployedCash;
  const nonRegShareBefore =
    prevInvestable > 0.01 ? Math.min(1, accountBalances.non_reg / prevInvestable) : 0;
  const spDivRate = monthlyDivFactor - 1;
  const ndxDivRate = monthlyNdxDivFactor - 1;
  const blendedDivRate =
    ndxWeight > 0 && ndxPoint
      ? (1 - ndxWeight) * spDivRate + ndxWeight * ndxDivRate
      : spDivRate;
  const nonRegDivEarned = nonRegShareBefore * (equities * blendedDivRate);
  const nonRegCashInterestEarned =
    nonRegShareBefore * (undeployedCash * monthlyCashReturn) +
    cashReserve * monthlyCashReturn;
  const nonRegInvestableInterest = nonRegShareBefore * (undeployedCash * monthlyCashReturn);

  if (monthOffset % 12 === 1) {
    ytdNonRegInterestNominal = 0;
    ytdNonRegDividendsNominal = 0;
    ytdNonRegRealizedCapGainsNominal = 0;
  }
  ytdNonRegDividendsNominal += nonRegDivEarned;
  ytdNonRegInterestNominal += nonRegCashInterestEarned;
  if (ctx.income) {
    ctx.income.dividendsTotal += equities * blendedDivRate;
    ctx.income.dividendsNonReg += nonRegDivEarned;
    ctx.income.interest += (undeployedCash + cashReserve) * monthlyCashReturn;
  }

  equities = Math.max(0, equities * (1 + monthlyEquityReturn));
  cashReserve = Math.max(0, cashReserve * (1 + monthlyCashReturn));
  undeployedCash = Math.max(0, undeployedCash * (1 + monthlyCashReturn));
  const nextInvestable = equities + undeployedCash;
  if (prevInvestable > 0) {
    accountBalances = scaleAccountBalances(accountBalances, nextInvestable / prevInvestable);
    nonRegAcb = Math.min(
      accountBalances.non_reg,
      nonRegAcb + nonRegDivEarned + nonRegInvestableInterest,
    );
  }

  // 1b. Market Timing (uses S&P 500 or NASDAQ ATH/local-peak drawdown depending on athTriggerIndex & drawdownReference)
  const useNdxTrigger = params.athTriggerIndex === 'nasdaq' && Boolean(ndxPoint);
  const triggerClose = useNdxTrigger && ndxPoint ? ndxPoint.close : point.close;
  if (triggerClose > triggerLocalPeak) {
    triggerLocalPeak = triggerClose;
    triggerLocalPeakDate = point.ym;
  }
  const localTriggerDrawdown =
    triggerLocalPeak > 0 ? triggerClose / triggerLocalPeak - 1 : 0;
  const useLocalPeak = params.drawdownReference === 'local_peak';
  const triggerAth = useLocalPeak
    ? triggerLocalPeak
    : useNdxTrigger && ndxPoint
      ? ndxPoint.ath
      : point.ath;
  const triggerAthDate = useLocalPeak
    ? triggerLocalPeakDate
    : useNdxTrigger && ndxPoint
      ? ndxPoint.athDate
      : point.athDate;
  const triggerDrawdown = useLocalPeak
    ? localTriggerDrawdown
    : useNdxTrigger && ndxPoint
      ? ndxPoint.marketDrawdown
      : point.marketDrawdown;
  const triggerSuffix = useNdxTrigger ? ' (NDX)' : '';
  const idxName = useNdxTrigger ? 'NASDAQ' : 'S&P';
  const refName = useLocalPeak ? 'Peak' : 'ATH';
  const exitPrefix = useLocalPeak ? 'Peak Drawdown Exit' : 'ATH Drawdown Exit';

  if (params.marketTimingStrategy === 'drawdown_exit') {
    const exitThreshold = getDrawdownExitThreshold(params);
    const spreadStep = Math.max(
      1,
      Math.min(12, Math.round(params.drawdownExitSpreadStepMonths)),
    );
    const totalTranches = getDrawdownExitTotalTranches(params);
    if (reentryMonthsRemaining > 0) {
      reentryMonthsRemaining -= 1;
      if (reentryMonthsRemaining === 0) {
        const targetEqWeight = getTargetEquityWeight(params, monthOffset);
        const deployed = deployDrawdownExitTranche(
          equities,
          undeployedCash,
          targetEqWeight,
          totalTranches,
        );
        const tradeBalances = executePortfolioTrade(
          { equities, undeployedCash },
          {
            type: 'buy',
            amount: deployed.deployedAmt,
            reason: totalTranches > 1 ? 'Re-Entry Tranche' : 'Re-Entry Buy',
            detail: totalTranches > 1
              ? `After ${params.drawdownExitReentryMonths}m wait (1/${totalTranches} spread${spreadStep > 1 ? `, every ${spreadStep}m` : ''})`
              : `After ${params.drawdownExitReentryMonths}m wait window`,
          },
          onTrade,
        );
        equities = tradeBalances.equities;
        undeployedCash = tradeBalances.undeployedCash;
        reentrySpreadRemaining = deployed.nextRemaining;
        reentrySpreadWaitMonths = reentrySpreadRemaining > 0 ? spreadStep : 0;
        hasReentered = true;
        if (reentrySpreadRemaining === 0) {
          if (useLocalPeak) {
            triggerLocalPeak = triggerClose;
            triggerLocalPeakDate = point.ym;
            drawdownExitArmed = true;
          } else {
            drawdownExitArmed = triggerDrawdown > exitThreshold;
          }
        }
      }
    } else if (reentrySpreadRemaining > 0) {
      reentrySpreadWaitMonths -= 1;
      if (reentrySpreadWaitMonths <= 0) {
        const targetEqWeight = getTargetEquityWeight(params, monthOffset);
        const deployed = deployDrawdownExitTranche(
          equities,
          undeployedCash,
          targetEqWeight,
          reentrySpreadRemaining,
        );
        const trancheNum = totalTranches - deployed.nextRemaining;
        const tradeBalances = executePortfolioTrade(
          { equities, undeployedCash },
          {
            type: 'buy',
            amount: deployed.deployedAmt,
            reason: 'Re-Entry Tranche',
            detail: `Re-entry spread ${trancheNum}/${totalTranches}${spreadStep > 1 ? ` (every ${spreadStep}m)` : ''}`,
          },
          onTrade,
        );
        equities = tradeBalances.equities;
        undeployedCash = tradeBalances.undeployedCash;
        reentrySpreadRemaining = deployed.nextRemaining;
        reentrySpreadWaitMonths = reentrySpreadRemaining > 0 ? spreadStep : 0;
        hasReentered = true;
        if (reentrySpreadRemaining === 0) {
          if (useLocalPeak) {
            triggerLocalPeak = triggerClose;
            triggerLocalPeakDate = point.ym;
            drawdownExitArmed = true;
          } else {
            drawdownExitArmed = triggerDrawdown > exitThreshold;
          }
        }
      }
    } else {
      if (!drawdownExitArmed && triggerDrawdown > exitThreshold) {
        drawdownExitArmed = true;
      }
      if (drawdownExitArmed && triggerDrawdown <= exitThreshold) {
        const exitAmt = equities;
        if (exitAmt > 0.01) {
          const gainInfo = recordNonRegRealizedGain(
            exitAmt,
            accountBalances,
            nonRegAcb,
            equities + undeployedCash,
          );
          ytdNonRegRealizedCapGainsNominal += gainInfo.realizedGain;
          nonRegAcb = gainInfo.nextNonRegAcb;
        }
        const dropPct = Math.round(Math.abs(params.drawdownExitDropPct) * 100);
        const ddPct = (triggerDrawdown * 100).toFixed(1);
        const triggerDetail = `${idxName} ${formatIndexNum(triggerClose)} vs ${idxName} ${refName} ${formatIndexNum(triggerAth)} (${triggerAthDate}) — ${ddPct}%, crossed -${dropPct}%`;
        const tradeBalances = exitAmt > 0.01
          ? executePortfolioTrade(
              { equities, undeployedCash },
              {
                type: 'sell',
                amount: exitAmt,
                reason: `${exitPrefix} (-${dropPct}%)${triggerSuffix}`,
                detail: triggerDetail,
              },
              onTrade,
            )
          : { equities, undeployedCash };
        equities = tradeBalances.equities;
        undeployedCash = tradeBalances.undeployedCash;
        if (onTrade) {
          if (exitAmt <= 0.01) {
            onTrade(
              'wait',
              0,
              `Wait Window Started (-${dropPct}%)${triggerSuffix}`,
              `${triggerDetail}; waiting ${params.drawdownExitReentryMonths}m to buy`,
              equities,
              undeployedCash,
            );
          }
        }
        reentryMonthsRemaining = Math.max(1, Math.round(params.drawdownExitReentryMonths));
        reentrySpreadRemaining = 0;
        reentrySpreadWaitMonths = 0;
        drawdownExitArmed = false;
      }
    }
  } else if (params.marketTimingStrategy === 'dip_buy_ath_sell') {
    const eqBeforeDip = equities;
    const invBeforeDip = equities + undeployedCash;
    const targetEqWeight = getTargetEquityWeight(params, monthOffset);
    const updated = applyDipBuyAthSell(
      triggerClose,
      triggerAth,
      triggerAthDate,
      triggerDrawdown,
      targetEqWeight,
      equities,
      undeployedCash,
      dipBuyAthSellState,
      onTrade
        ? (type, amt, reason, detail, eqAfter, cashAfter) =>
            onTrade(type, amt, `${reason}${triggerSuffix}`, detail, eqAfter, cashAfter)
        : undefined,
      idxName,
      refName,
    );
    if (updated.equities < eqBeforeDip - 0.01) {
      const gainInfo = recordNonRegRealizedGain(
        eqBeforeDip - updated.equities,
        accountBalances,
        nonRegAcb,
        invBeforeDip,
      );
      ytdNonRegRealizedCapGainsNominal += gainInfo.realizedGain;
      nonRegAcb = gainInfo.nextNonRegAcb;
    }
    equities = updated.equities;
    undeployedCash = updated.undeployedCash;
    dipBuyAthSellState = updated.state;
  }

  // 2. Capital Deployment (for DCA and Drawdown Tranches)
  const eqBeforeDep = equities;
  const invBeforeDep = equities + undeployedCash;
  const deployed = applyMonthlyDeployment(
    params,
    monthOffset,
    localDrawdown,
    equities,
    undeployedCash,
    tranchesTriggered,
    reentryMonthsRemaining + reentrySpreadRemaining,
    hasReentered,
    onTrade,
  );
  if (deployed.equities < eqBeforeDep - 0.01) {
    const gainInfo = recordNonRegRealizedGain(
      eqBeforeDep - deployed.equities,
      accountBalances,
      nonRegAcb,
      invBeforeDep,
    );
    ytdNonRegRealizedCapGainsNominal += gainInfo.realizedGain;
    nonRegAcb = gainInfo.nextNonRegAcb;
  }
  equities = deployed.equities;
  undeployedCash = deployed.undeployedCash;
  tranchesTriggered = deployed.tranchesTriggered;

  const waitMonths = getEffectiveInitialWaitMonths(params);
  const canRebalance =
    reentryMonthsRemaining + reentrySpreadRemaining === 0 &&
    monthOffset >= waitMonths &&
    params.marketTimingStrategy !== 'dip_buy_ath_sell' &&
    (params.deploymentStrategy !== 'all_cash' || hasReentered) &&
    ((params.deploymentStrategy !== 'dca' &&
      params.deploymentStrategy !== 'drawdown_tranches') ||
      monthOffset > waitMonths + params.dcaMonths);

  // 3-6. Cashflows, Guardrails, Refill & Rebalancing
  const cashflowOut = applyMonthlyCashflowsAndRebalance({
    params,
    monthOffset,
    ym: point.ym,
    close: point.close,
    localDrawdown,
    equities,
    cashReserve,
    undeployedCash,
    accountBalances,
    nonRegAcb,
    ytdTaxableIncomeReal,
    ytdNonRegInterestNominal,
    ytdNonRegDividendsNominal,
    ytdNonRegRealizedCapGainsNominal,
    realPeak,
    spendingScale,
    canRebalance,
    onTrade,
    income: ctx.income,
  });

  return {
    equities: cashflowOut.equities,
    cashReserve: cashflowOut.cashReserve,
    undeployedCash: cashflowOut.undeployedCash,
    accountBalances: cashflowOut.accountBalances,
    nonRegAcb: cashflowOut.nonRegAcb,
    ytdTaxableIncomeReal: cashflowOut.ytdTaxableIncomeReal,
    ytdNonRegInterestNominal: cashflowOut.ytdNonRegInterestNominal,
    ytdNonRegDividendsNominal: cashflowOut.ytdNonRegDividendsNominal,
    ytdNonRegRealizedCapGainsNominal: cashflowOut.ytdNonRegRealizedCapGainsNominal,
    realPeak: cashflowOut.realPeak,
    localPeakSp500,
    triggerLocalPeak,
    triggerLocalPeakDate,
    spendingScale: cashflowOut.spendingScale,
    tranchesTriggered,
    reentryMonthsRemaining,
    reentrySpreadRemaining,
    reentrySpreadWaitMonths,
    drawdownExitArmed,
    hasReentered,
    dipBuyAthSellState,
    snapshot: cashflowOut.snapshot,
    depleted: cashflowOut.depleted,
  };
}

function simulateCohortDaily(
  series: MonthlyPoint[],
  startIdx: number,
  params: SimulationParams,
  dailySeries: DailyPoint[],
  options?: SimulateCohortOptions,
): CohortResult {
  const startPoint = series[startIdx];
  const dailyStartIdx = findDailyMonthEndIndex(dailySeries, startPoint.ym);
  const startDay = dailySeries[dailyStartIdx] ?? {
    date: startPoint.ym,
    close: startPoint.close,
    ath: startPoint.ath,
    athDate: startPoint.athDate,
    marketDrawdown: startPoint.marketDrawdown,
  };
  const targetMonths = Math.max(12, Math.round(params.horizonYears * 12));

  const initialBuckets = getInitialPortfolioAdjustment(params);
  let equities = initialBuckets.equities;
  let cashReserve = initialBuckets.cashReserve;
  let undeployedCash = initialBuckets.undeployedCash;
  let accountBalances = initAccountBalances(params);
  let nonRegAcb = initNonRegAcb(accountBalances.non_reg, params);
  let ytdTaxableIncomeReal = 0;
  let ytdNonRegInterestNominal = 0;
  let ytdNonRegDividendsNominal = 0;
  const income = createIncomeAccumulator();
  let ytdNonRegRealizedCapGainsNominal = 0;
  if (initialBuckets.trade?.type === 'sell') {
    const startEqBefore = getStartingInvestableCad(params) * Math.max(0, Math.min(1, params.currentEquityPct));
    const gainInfo = recordNonRegRealizedGain(
      initialBuckets.trade.amountNominal,
      accountBalances,
      nonRegAcb,
      getStartingInvestableCad(params),
    );
    if (startEqBefore > 0.01) {
      ytdNonRegRealizedCapGainsNominal += gainInfo.realizedGain;
      nonRegAcb = gainInfo.nextNonRegAcb;
    }
  }

  const recordTx = Boolean(options?.recordTransactions);
  const transactions: TradeTransaction[] | undefined = recordTx ? [] : undefined;
  if (transactions && initialBuckets.trade) {
    transactions.push({
      type: initialBuckets.trade.type,
      date: startDay.date,
      ym: startPoint.ym,
      amountNominal: initialBuckets.trade.amountNominal,
      amountReal: initialBuckets.trade.amountNominal,
      equitiesNominal: equities,
      cashNominal: undeployedCash,
      equitiesReal: equities,
      cashReal: undeployedCash,
      sp500Close: startDay.close,
      reason: initialBuckets.trade.reason,
      detail: initialBuckets.trade.detail,
      remainingAccounts: getRemainingAccountBalances(accountBalances, cashReserve, 1),
    });
  }

  const startingInvestableCad = getStartingInvestableCad(params);
  const startingTotalCad = startingInvestableCad + params.cashReserveCad;
  let realPeak = startingTotalCad;
  let localPeakSp500 = startDay.close;
  let spendingScale = 1.0;
  let tranchesTriggered = 0;
  let reentryDaysRemaining = 0;
  let reentrySpreadMonthsRemaining = 0;
  let reentrySpreadDaysUntilNext = 0;
  let hasReentered = false;
  const nasdaqLookup = options?.nasdaqLookup;
  const startNdxDay = nasdaqLookup?.dailyByDate.get(startDay.date) ??
    nasdaqLookup?.monthlyByYm.get(startPoint.ym);
  const useStartNdxTrigger =
    params.athTriggerIndex === 'nasdaq' && Boolean(startNdxDay);
  const startTriggerClose =
    useStartNdxTrigger && startNdxDay ? startNdxDay.close : startDay.close;
  let triggerLocalPeak = startTriggerClose;
  let triggerLocalPeakDate = startDay.date;
  const useLocalPeak = params.drawdownReference === 'local_peak';
  const startTriggerAth = useLocalPeak
    ? startTriggerClose
    : useStartNdxTrigger && startNdxDay
      ? startNdxDay.ath
      : startDay.ath;
  const startTriggerAthDate = useLocalPeak
    ? startDay.date
    : useStartNdxTrigger && startNdxDay
      ? startNdxDay.athDate
      : startDay.athDate;
  const startTriggerDrawdown =
    useStartNdxTrigger && startNdxDay
      ? startNdxDay.marketDrawdown
      : startDay.marketDrawdown;

  let drawdownExitArmed = useLocalPeak
    ? true
    : startTriggerDrawdown > getDrawdownExitThreshold(params);
  let dipBuyAthSellState = createInitialDipBuyAthSellState(
    startTriggerAth,
    startTriggerAthDate,
  );

  let survived = true;
  let depletionYear: number | null = null;
  let minTotalNominal = startingTotalCad;
  let minTotalReal = startingTotalCad;
  const tightThreshold =
    startingTotalCad * Math.max(0, Math.min(1, params.tightThresholdPct));
  let tightMonths = 0;
  let maxRealPortfolioDrawdown = 0;
  let maxSp500DrawdownY1to5 = 0;
  let maxSp500DrawdownY1to10 = 0;
  let currentUnderwater = 0;
  let longestUnderwaterMonths = 0;
  let totalWithdrawnReal = 0;

  const snapshots: MonthlySnapshot[] = [
    {
      monthIndex: 0,
      yearNumber: 0,
      ym: startPoint.ym,
      equitiesNominal: equities,
      cashReserveNominal: cashReserve,
      undeployedCashNominal: undeployedCash,
      totalNominal: startingTotalCad,
      nonRegNominal: accountBalances.non_reg,
      tfsaNominal: accountBalances.tfsa,
      rrspNominal: accountBalances.rrsp,
      annualExpenseNominal: params.annualSpendingCad,
      equitiesReal: equities,
      cashReserveReal: cashReserve,
      undeployedCashReal: undeployedCash,
      totalReal: startingTotalCad,
      nonRegReal: accountBalances.non_reg,
      tfsaReal: accountBalances.tfsa,
      rrspReal: accountBalances.rrsp,
      annualExpenseReal: params.annualSpendingCad,
      withdrawalNominal: 0,
      withdrawalReal: 0,
      fundingSource: 'portfolio',
      sp500Close: startDay.close,
      sp500Drawdown: 0,
      portfolioRealDrawdown: 0,
    },
  ];

  const monthlyDivFactor = Math.pow(1 + Math.max(0, params.dividendYield), 1 / 12);
  const monthlyNdxDivFactor = Math.pow(
    1 + Math.max(0, params.nasdaqDividendYield),
    1 / 12,
  );
  const monthlyMerFactor = 1 - Math.max(0, params.mer) / 12;
  const monthlyCashFactor = Math.pow(1 + Math.max(0, params.cashYield), 1 / 12);
  const ndxWeight = Math.max(0, Math.min(1, params.nasdaqEquityPct));

  let monthOffset = 0;
  let dayInMonth = 0;
  let lastDay: { date: string; ym: string; close: number } = startDay;
  let lastCpiDaily = 1;

  for (
    let d = dailyStartIdx + 1;
    d < dailySeries.length && monthOffset < targetMonths;
    d += 1
  ) {
    const day = dailySeries[d];
    dayInMonth += 1;
    const daysInMonth = Math.max(1, day.daysInMonth);

    const dailyDivFactor = Math.pow(monthlyDivFactor, 1 / daysInMonth);
    const dailyNdxDivFactor = Math.pow(monthlyNdxDivFactor, 1 / daysInMonth);
    const dailyMerFactor = Math.pow(monthlyMerFactor, 1 / daysInMonth);
    const spDailyEquityReturn =
      (1 + day.priceReturn) * dailyDivFactor * dailyMerFactor - 1;
    const ndxDay = nasdaqLookup?.dailyByDate.get(day.date);
    const dailyEquityReturn =
      ndxWeight > 0 && ndxDay
        ? (1 - ndxWeight) * spDailyEquityReturn +
          ndxWeight *
            ((1 + ndxDay.priceReturn) * dailyNdxDivFactor * dailyMerFactor - 1)
        : spDailyEquityReturn;
    const dailyCashReturn = Math.pow(monthlyCashFactor, 1 / daysInMonth) - 1;

    const prevInvestable = equities + undeployedCash;
    const nonRegShareBefore =
      prevInvestable > 0.01 ? Math.min(1, accountBalances.non_reg / prevInvestable) : 0;
    const spDailyDivRate = dailyDivFactor - 1;
    const ndxDailyDivRate = dailyNdxDivFactor - 1;
    const blendedDailyDivRate =
      ndxWeight > 0 && ndxDay
        ? (1 - ndxWeight) * spDailyDivRate + ndxWeight * ndxDailyDivRate
        : spDailyDivRate;
    const nonRegDivEarned = nonRegShareBefore * (equities * blendedDailyDivRate);
    const nonRegCashInterestEarned =
      nonRegShareBefore * (undeployedCash * dailyCashReturn) +
      cashReserve * dailyCashReturn;
    const nonRegInvestableInterest = nonRegShareBefore * (undeployedCash * dailyCashReturn);

    ytdNonRegDividendsNominal += nonRegDivEarned;
    ytdNonRegInterestNominal += nonRegCashInterestEarned;
    income.dividendsTotal += equities * blendedDailyDivRate;
    income.dividendsNonReg += nonRegDivEarned;
    income.interest += (undeployedCash + cashReserve) * dailyCashReturn;

    equities = Math.max(0, equities * (1 + dailyEquityReturn));
    cashReserve = Math.max(0, cashReserve * (1 + dailyCashReturn));
    undeployedCash = Math.max(0, undeployedCash * (1 + dailyCashReturn));
    const nextInvestable = equities + undeployedCash;
    if (prevInvestable > 0) {
      accountBalances = scaleAccountBalances(accountBalances, nextInvestable / prevInvestable);
      nonRegAcb = Math.min(
        accountBalances.non_reg,
        nonRegAcb + nonRegDivEarned + nonRegInvestableInterest,
      );
    }

    if (day.close > localPeakSp500) {
      localPeakSp500 = day.close;
    }
    const localDrawdown = localPeakSp500 > 0 ? day.close / localPeakSp500 - 1 : 0;

    // Track daily extremes before month-end cashflows
    const cpiFactorDaily = Math.pow(
      1 + params.inflationRate,
      (monthOffset + dayInMonth / daysInMonth) / 12,
    );
    lastDay = day;
    lastCpiDaily = cpiFactorDaily;
    const recordDailyTrade: TradeCallback | undefined = transactions
      ? (
          type,
          amountNominal,
          reason,
          detail,
          equitiesAfterNominal,
          cashAfterNominal,
          extra,
        ) => {
          if (type !== 'wait' && amountNominal <= 0.01) return;
          transactions.push({
            type,
            date: day.date,
            ym: day.ym,
            amountNominal,
            amountReal: amountNominal / cpiFactorDaily,
            equitiesNominal: equitiesAfterNominal,
            cashNominal: cashAfterNominal,
            equitiesReal: equitiesAfterNominal / cpiFactorDaily,
            cashReal: cashAfterNominal / cpiFactorDaily,
            sp500Close: day.close,
            reason,
            remainingAccounts: getRemainingAccountBalances(
              accountBalances,
              cashReserve,
              cpiFactorDaily,
            ),
            ...(detail ? { detail } : {}),
            ...(extra ?? {}),
          });
        }
      : undefined;

    // Daily Market Timing evaluation (uses S&P 500 or NASDAQ ATH/local-peak drawdown depending on athTriggerIndex & drawdownReference)
    const useNdxTrigger = params.athTriggerIndex === 'nasdaq' && Boolean(ndxDay);
    const triggerClose = useNdxTrigger && ndxDay ? ndxDay.close : day.close;
    if (triggerClose > triggerLocalPeak) {
      triggerLocalPeak = triggerClose;
      triggerLocalPeakDate = day.date;
    }
    const localTriggerDrawdown =
      triggerLocalPeak > 0 ? triggerClose / triggerLocalPeak - 1 : 0;
    const triggerAth = useLocalPeak
      ? triggerLocalPeak
      : useNdxTrigger && ndxDay
        ? ndxDay.ath
        : day.ath;
    const triggerAthDate = useLocalPeak
      ? triggerLocalPeakDate
      : useNdxTrigger && ndxDay
        ? ndxDay.athDate
        : day.athDate;
    const triggerDrawdown = useLocalPeak
      ? localTriggerDrawdown
      : useNdxTrigger && ndxDay
        ? ndxDay.marketDrawdown
        : day.marketDrawdown;
    const triggerSuffix = useNdxTrigger ? ' (NDX)' : '';
    const idxName = useNdxTrigger ? 'NASDAQ' : 'S&P';
    const refName = useLocalPeak ? 'Peak' : 'ATH';
    const exitPrefix = useLocalPeak ? 'Peak Drawdown Exit' : 'ATH Drawdown Exit';

    const approxMonthOffset = monthOffset + (day.isMonthEnd ? 1 : dayInMonth / daysInMonth);
    if (params.marketTimingStrategy === 'drawdown_exit') {
      const exitThreshold = getDrawdownExitThreshold(params);
      const spreadStep = Math.max(
        1,
        Math.min(12, Math.round(params.drawdownExitSpreadStepMonths)),
      );
      const totalTranches = getDrawdownExitTotalTranches(params);
      if (reentryDaysRemaining > 0) {
        reentryDaysRemaining -= 1;
        if (reentryDaysRemaining === 0) {
          const targetEqWeight = getTargetEquityWeight(params, approxMonthOffset);
          const deployed = deployDrawdownExitTranche(
            equities,
            undeployedCash,
            targetEqWeight,
            totalTranches,
          );
          const tradeBalances = executePortfolioTrade(
            { equities, undeployedCash },
            {
              type: 'buy',
              amount: deployed.deployedAmt,
              reason: totalTranches > 1 ? 'Re-Entry Tranche' : 'Re-Entry Buy',
              detail: totalTranches > 1
                ? `After ${params.drawdownExitReentryMonths}m wait (1/${totalTranches} spread${spreadStep > 1 ? `, every ${spreadStep}m` : ''})`
                : `After ${params.drawdownExitReentryMonths}m wait window`,
            },
            recordDailyTrade,
          );
          equities = tradeBalances.equities;
          undeployedCash = tradeBalances.undeployedCash;
          reentrySpreadMonthsRemaining = deployed.nextRemaining;
          hasReentered = true;
          if (reentrySpreadMonthsRemaining > 0) {
            reentrySpreadDaysUntilNext = 21 * spreadStep;
          } else {
            if (useLocalPeak) {
              triggerLocalPeak = triggerClose;
              triggerLocalPeakDate = day.date;
              drawdownExitArmed = true;
            } else {
              drawdownExitArmed = triggerDrawdown > exitThreshold;
            }
          }
        }
      } else if (reentrySpreadMonthsRemaining > 0) {
        reentrySpreadDaysUntilNext -= 1;
        if (reentrySpreadDaysUntilNext <= 0) {
          const targetEqWeight = getTargetEquityWeight(params, approxMonthOffset);
          const deployed = deployDrawdownExitTranche(
            equities,
            undeployedCash,
            targetEqWeight,
            reentrySpreadMonthsRemaining,
          );
          const trancheNum = totalTranches - deployed.nextRemaining;
          const tradeBalances = executePortfolioTrade(
            { equities, undeployedCash },
            {
              type: 'buy',
              amount: deployed.deployedAmt,
              reason: 'Re-Entry Tranche',
              detail: `Re-entry spread ${trancheNum}/${totalTranches}${spreadStep > 1 ? ` (every ${spreadStep}m)` : ''}`,
            },
            recordDailyTrade,
          );
          equities = tradeBalances.equities;
          undeployedCash = tradeBalances.undeployedCash;
          reentrySpreadMonthsRemaining = deployed.nextRemaining;
          hasReentered = true;
          if (reentrySpreadMonthsRemaining > 0) {
            reentrySpreadDaysUntilNext = 21 * spreadStep;
          } else {
            if (useLocalPeak) {
              triggerLocalPeak = triggerClose;
              triggerLocalPeakDate = day.date;
              drawdownExitArmed = true;
            } else {
              drawdownExitArmed = triggerDrawdown > exitThreshold;
            }
          }
        }
      } else {
        if (!drawdownExitArmed && triggerDrawdown > exitThreshold) {
          drawdownExitArmed = true;
        }
        if (drawdownExitArmed && triggerDrawdown <= exitThreshold) {
          const exitAmt = equities;
          if (exitAmt > 0.01) {
            const gainInfo = recordNonRegRealizedGain(
              exitAmt,
              accountBalances,
              nonRegAcb,
              equities + undeployedCash,
            );
            ytdNonRegRealizedCapGainsNominal += gainInfo.realizedGain;
            nonRegAcb = gainInfo.nextNonRegAcb;
          }
          const dropPct = Math.round(Math.abs(params.drawdownExitDropPct) * 100);
          const ddPct = (triggerDrawdown * 100).toFixed(1);
          const triggerDetail = `${idxName} ${formatIndexNum(triggerClose)} vs ${idxName} ${refName} ${formatIndexNum(triggerAth)} (${triggerAthDate}) — ${ddPct}%, crossed -${dropPct}%`;
          const tradeBalances = exitAmt > 0.01
            ? executePortfolioTrade(
                { equities, undeployedCash },
                {
                  type: 'sell',
                  amount: exitAmt,
                  reason: `${exitPrefix} (-${dropPct}%)${triggerSuffix}`,
                  detail: triggerDetail,
                },
                recordDailyTrade,
              )
            : { equities, undeployedCash };
          equities = tradeBalances.equities;
          undeployedCash = tradeBalances.undeployedCash;
          if (recordDailyTrade) {
            if (exitAmt <= 0.01) {
              recordDailyTrade(
                'wait',
                0,
                `Wait Window Started (-${dropPct}%)${triggerSuffix}`,
                `${triggerDetail}; waiting ${params.drawdownExitReentryMonths}m to buy`,
                equities,
                undeployedCash,
              );
            }
          }
          reentryDaysRemaining = Math.max(
            1,
            Math.round(params.drawdownExitReentryMonths * 21),
          );
          reentrySpreadMonthsRemaining = 0;
          reentrySpreadDaysUntilNext = 0;
          drawdownExitArmed = false;
        }
      }
    } else if (params.marketTimingStrategy === 'dip_buy_ath_sell') {
      const eqBeforeDip = equities;
      const invBeforeDip = equities + undeployedCash;
      const targetEqWeight = getTargetEquityWeight(params, approxMonthOffset);
      const updated = applyDipBuyAthSell(
        triggerClose,
        triggerAth,
        triggerAthDate,
        triggerDrawdown,
        targetEqWeight,
        equities,
        undeployedCash,
        dipBuyAthSellState,
        recordDailyTrade
          ? (type, amt, reason, detail, eqAfter, cashAfter) =>
              recordDailyTrade(type, amt, `${reason}${triggerSuffix}`, detail, eqAfter, cashAfter)
          : undefined,
        idxName,
        refName,
      );
      if (updated.equities < eqBeforeDip - 0.01) {
        const gainInfo = recordNonRegRealizedGain(
          eqBeforeDip - updated.equities,
          accountBalances,
          nonRegAcb,
          invBeforeDip,
        );
        ytdNonRegRealizedCapGainsNominal += gainInfo.realizedGain;
        nonRegAcb = gainInfo.nextNonRegAcb;
      }
      equities = updated.equities;
      undeployedCash = updated.undeployedCash;
      dipBuyAthSellState = updated.state;
    }

    const waitMonthsDaily = getEffectiveInitialWaitMonths(params);
    const canRebalanceDaily =
      reentryDaysRemaining + reentrySpreadMonthsRemaining === 0 &&
      monthOffset >= waitMonthsDaily &&
      params.marketTimingStrategy !== 'dip_buy_ath_sell' &&
      (params.deploymentStrategy !== 'all_cash' || hasReentered) &&
      ((params.deploymentStrategy !== 'dca' &&
        params.deploymentStrategy !== 'drawdown_tranches') ||
        monthOffset >= waitMonthsDaily + params.dcaMonths);

    // Intra-month threshold rebalancing if not month-end
    if (
      canRebalanceDaily &&
      !day.isMonthEnd &&
      params.rebalanceMode === 'threshold' &&
      equities + undeployedCash > 1
    ) {
      const targetEqWeight = getTargetEquityWeight(params, approxMonthOffset);
      if (Math.abs(equities / (equities + undeployedCash) - targetEqWeight) > 0.05) {
        const rebalanced = rebalancePortfolio(equities, undeployedCash, targetEqWeight);
        const rebalanceAmount = Math.abs(rebalanced.equities - equities);
        const tradeBalances = rebalanceAmount > 0.01
          ? executePortfolioTrade(
              { equities, undeployedCash },
              {
                type: rebalanced.equities > equities ? 'buy' : 'sell',
                amount: rebalanceAmount,
                reason: 'Threshold Rebalance',
                detail: `Rebalance to ${Math.round(targetEqWeight * 100)}% equities`,
              },
              recordDailyTrade,
            )
          : rebalanced;
        if (rebalanced.equities < equities - 0.01) {
          const gainInfo = recordNonRegRealizedGain(
            equities - rebalanced.equities,
            accountBalances,
            nonRegAcb,
            equities + undeployedCash,
          );
          ytdNonRegRealizedCapGainsNominal += gainInfo.realizedGain;
          nonRegAcb = gainInfo.nextNonRegAcb;
        }
        equities = tradeBalances.equities;
        undeployedCash = tradeBalances.undeployedCash;
      }
    }

    const totalNominalDaily = equities + cashReserve + undeployedCash;
    const totalRealDaily = totalNominalDaily / cpiFactorDaily;
    if (totalNominalDaily < minTotalNominal) {
      minTotalNominal = totalNominalDaily;
    }
    if (survived && totalRealDaily < tightThreshold) {
      tightMonths += 1 / daysInMonth;
    }
    if (totalRealDaily > realPeak) {
      realPeak = totalRealDaily;
    }
    const dailyPortfolioDd = realPeak > 0 ? totalRealDaily / realPeak - 1 : 0;
    if (totalRealDaily < minTotalReal) {
      minTotalReal = totalRealDaily;
    }
    if (dailyPortfolioDd < maxRealPortfolioDrawdown) {
      maxRealPortfolioDrawdown = dailyPortfolioDd;
    }
    if (monthOffset < 60 && localDrawdown < maxSp500DrawdownY1to5) {
      maxSp500DrawdownY1to5 = localDrawdown;
    }
    if (monthOffset < 120 && localDrawdown < maxSp500DrawdownY1to10) {
      maxSp500DrawdownY1to10 = localDrawdown;
    }

    if (day.isMonthEnd) {
      monthOffset += 1;
      dayInMonth = 0;

      const eqBeforeDep = equities;
      const invBeforeDep = equities + undeployedCash;
      const deployed = applyMonthlyDeployment(
        params,
        monthOffset,
        localDrawdown,
        equities,
        undeployedCash,
        tranchesTriggered,
        reentryDaysRemaining + reentrySpreadMonthsRemaining,
        hasReentered,
        recordDailyTrade,
      );
      if (deployed.equities < eqBeforeDep - 0.01) {
        const gainInfo = recordNonRegRealizedGain(
          eqBeforeDep - deployed.equities,
          accountBalances,
          nonRegAcb,
          invBeforeDep,
        );
        ytdNonRegRealizedCapGainsNominal += gainInfo.realizedGain;
        nonRegAcb = gainInfo.nextNonRegAcb;
      }
      equities = deployed.equities;
      undeployedCash = deployed.undeployedCash;
      tranchesTriggered = deployed.tranchesTriggered;

      const canRebalanceMonthEnd =
        reentryDaysRemaining + reentrySpreadMonthsRemaining === 0 &&
        monthOffset >= waitMonthsDaily &&
        params.marketTimingStrategy !== 'dip_buy_ath_sell' &&
        (params.deploymentStrategy !== 'all_cash' || hasReentered) &&
        ((params.deploymentStrategy !== 'dca' &&
          params.deploymentStrategy !== 'drawdown_tranches') ||
          monthOffset > waitMonthsDaily + params.dcaMonths);

      const cashflowOut = applyMonthlyCashflowsAndRebalance({
        params,
        monthOffset,
        ym: day.ym,
        close: day.close,
        localDrawdown,
        equities,
        cashReserve,
        undeployedCash,
        accountBalances,
        nonRegAcb,
        ytdTaxableIncomeReal,
        ytdNonRegInterestNominal,
        ytdNonRegDividendsNominal,
        ytdNonRegRealizedCapGainsNominal,
        realPeak,
        spendingScale,
        canRebalance: canRebalanceMonthEnd,
        onTrade: recordDailyTrade,
        income,
      });

      equities = cashflowOut.equities;
      cashReserve = cashflowOut.cashReserve;
      undeployedCash = cashflowOut.undeployedCash;
      accountBalances = cashflowOut.accountBalances;
      nonRegAcb = cashflowOut.nonRegAcb;
      ytdTaxableIncomeReal = cashflowOut.ytdTaxableIncomeReal;
      ytdNonRegInterestNominal = cashflowOut.ytdNonRegInterestNominal;
      ytdNonRegDividendsNominal = cashflowOut.ytdNonRegDividendsNominal;
      ytdNonRegRealizedCapGainsNominal = cashflowOut.ytdNonRegRealizedCapGainsNominal;
      realPeak = cashflowOut.realPeak;
      spendingScale = cashflowOut.spendingScale;
      if (monthOffset % 12 === 0) {
        ytdNonRegInterestNominal = 0;
        ytdNonRegDividendsNominal = 0;
        ytdNonRegRealizedCapGainsNominal = 0;
      }

      const snap = cashflowOut.snapshot;
      snapshots.push(snap);
      totalWithdrawnReal += snap.withdrawalReal;

      if (snap.totalNominal < minTotalNominal) {
        minTotalNominal = snap.totalNominal;
      }
      if (snap.totalReal < minTotalReal) {
        minTotalReal = snap.totalReal;
      }
      if (snap.portfolioRealDrawdown < maxRealPortfolioDrawdown) {
        maxRealPortfolioDrawdown = snap.portfolioRealDrawdown;
      }
      if (snap.portfolioRealDrawdown < -0.001) {
        currentUnderwater += 1;
        if (currentUnderwater > longestUnderwaterMonths) {
          longestUnderwaterMonths = currentUnderwater;
        }
      } else {
        currentUnderwater = 0;
      }

      if (cashflowOut.depleted && survived) {
        survived = false;
        depletionYear = snap.yearNumber;
      }
    }
  }

  if (transactions) {
    flushIncomeEvents(
      income,
      makeStubRecorder(
        transactions,
        lastDay.date,
        lastDay.ym,
        lastDay.close,
        lastCpiDaily,
        accountBalances,
        cashReserve,
      ),
      equities,
      undeployedCash,
      true,
    );
  }

  const lastSnap = snapshots[snapshots.length - 1];
  const isPartial = monthOffset < targetMonths;

  return {
    startYm: startPoint.ym,
    startYear: startPoint.year,
    endYm: lastSnap.ym,
    yearsSimulated: Number((monthOffset / 12).toFixed(1)),
    isPartial,
    survived,
    depletionYear,
    startingTotalCad,
    startingInvestableCad,
    endingTotalNominal: lastSnap.totalNominal,
    endingTotalReal: lastSnap.totalReal,
    minTotalNominal,
    minTotalReal,
    tightMonths: Number(tightMonths.toFixed(2)),
    maxRealPortfolioDrawdown,
    maxSp500DrawdownY1to5,
    maxSp500DrawdownY1to10,
    longestUnderwaterMonths,
    totalWithdrawnReal,
    snapshots,
    ...(transactions ? { transactions } : {}),
  };
}

export function simulateCohort(
  series: MonthlyPoint[],
  startIdx: number,
  params: SimulationParams,
  dailySeries?: DailyPoint[],
  options?: SimulateCohortOptions,
): CohortResult {
  if (params.simulationGranularity === 'daily' && dailySeries && dailySeries.length > 0) {
    return simulateCohortDaily(series, startIdx, params, dailySeries, options);
  }

  const startPoint = series[startIdx];
  const targetMonths = Math.max(12, Math.round(params.horizonYears * 12));
  const availableMonths = Math.max(0, series.length - 1 - startIdx);
  const simMonths = Math.min(targetMonths, availableMonths);
  const isPartial = simMonths < targetMonths;

  const initialBuckets = getInitialPortfolioAdjustment(params);
  let equities = initialBuckets.equities;
  let cashReserve = initialBuckets.cashReserve;
  let undeployedCash = initialBuckets.undeployedCash;
  let accountBalances = initAccountBalances(params);
  let nonRegAcb = initNonRegAcb(accountBalances.non_reg, params);
  let ytdTaxableIncomeReal = 0;
  let ytdNonRegInterestNominal = 0;
  let ytdNonRegDividendsNominal = 0;
  const income = createIncomeAccumulator();
  let ytdNonRegRealizedCapGainsNominal = 0;
  if (initialBuckets.trade?.type === 'sell') {
    const startEqBefore = getStartingInvestableCad(params) * Math.max(0, Math.min(1, params.currentEquityPct));
    const gainInfo = recordNonRegRealizedGain(
      initialBuckets.trade.amountNominal,
      accountBalances,
      nonRegAcb,
      getStartingInvestableCad(params),
    );
    if (startEqBefore > 0.01) {
      ytdNonRegRealizedCapGainsNominal += gainInfo.realizedGain;
      nonRegAcb = gainInfo.nextNonRegAcb;
    }
  }

  const recordTx = Boolean(options?.recordTransactions);
  const transactions: TradeTransaction[] | undefined = recordTx ? [] : undefined;
  if (transactions && initialBuckets.trade) {
    transactions.push({
      type: initialBuckets.trade.type,
      date: startPoint.ym,
      ym: startPoint.ym,
      amountNominal: initialBuckets.trade.amountNominal,
      amountReal: initialBuckets.trade.amountNominal,
      equitiesNominal: equities,
      cashNominal: undeployedCash,
      equitiesReal: equities,
      cashReal: undeployedCash,
      sp500Close: startPoint.close,
      reason: initialBuckets.trade.reason,
      detail: initialBuckets.trade.detail,
      remainingAccounts: getRemainingAccountBalances(accountBalances, cashReserve, 1),
    });
  }

  const startingInvestableCad = getStartingInvestableCad(params);
  const startingTotalCad = startingInvestableCad + params.cashReserveCad;
  let realPeak = startingTotalCad;
  let localPeakSp500 = startPoint.close;
  let spendingScale = 1.0;
  let tranchesTriggered = 0;
  let reentryMonthsRemaining = 0;
  let reentrySpreadRemaining = 0;
  let reentrySpreadWaitMonths = 0;
  let hasReentered = false;
  const nasdaqLookup = options?.nasdaqLookup;
  const startNdxPt = nasdaqLookup?.monthlyByYm.get(startPoint.ym);
  const useStartNdxTrigger =
    params.athTriggerIndex === 'nasdaq' && Boolean(startNdxPt);
  const startTriggerClose =
    useStartNdxTrigger && startNdxPt ? startNdxPt.close : startPoint.close;
  let triggerLocalPeak = startTriggerClose;
  let triggerLocalPeakDate = startPoint.ym;
  const useLocalPeak = params.drawdownReference === 'local_peak';
  const startTriggerAth = useLocalPeak
    ? startTriggerClose
    : useStartNdxTrigger && startNdxPt
      ? startNdxPt.ath
      : startPoint.ath;
  const startTriggerAthDate = useLocalPeak
    ? startPoint.ym
    : useStartNdxTrigger && startNdxPt
      ? startNdxPt.athDate
      : startPoint.athDate;
  const startTriggerDrawdown =
    useStartNdxTrigger && startNdxPt
      ? startNdxPt.marketDrawdown
      : startPoint.marketDrawdown;

  let drawdownExitArmed = useLocalPeak
    ? true
    : startTriggerDrawdown > getDrawdownExitThreshold(params);
  let dipBuyAthSellState = createInitialDipBuyAthSellState(
    startTriggerAth,
    startTriggerAthDate,
  );

  let survived = true;
  let depletionYear: number | null = null;
  let minTotalNominal = startingTotalCad;
  let minTotalReal = startingTotalCad;
  const tightThreshold =
    startingTotalCad * Math.max(0, Math.min(1, params.tightThresholdPct));
  let tightMonths = 0;
  let maxRealPortfolioDrawdown = 0;
  let maxSp500DrawdownY1to5 = 0;
  let maxSp500DrawdownY1to10 = 0;
  let currentUnderwater = 0;
  let longestUnderwaterMonths = 0;
  let totalWithdrawnReal = 0;

  const snapshots: MonthlySnapshot[] = [
    {
      monthIndex: 0,
      yearNumber: 0,
      ym: startPoint.ym,
      equitiesNominal: equities,
      cashReserveNominal: cashReserve,
      undeployedCashNominal: undeployedCash,
      totalNominal: startingTotalCad,
      nonRegNominal: accountBalances.non_reg,
      tfsaNominal: accountBalances.tfsa,
      rrspNominal: accountBalances.rrsp,
      annualExpenseNominal: params.annualSpendingCad,
      equitiesReal: equities,
      cashReserveReal: cashReserve,
      undeployedCashReal: undeployedCash,
      totalReal: startingTotalCad,
      nonRegReal: accountBalances.non_reg,
      tfsaReal: accountBalances.tfsa,
      rrspReal: accountBalances.rrsp,
      annualExpenseReal: params.annualSpendingCad,
      withdrawalNominal: 0,
      withdrawalReal: 0,
      fundingSource: 'portfolio',
      sp500Close: startPoint.close,
      sp500Drawdown: 0,
      portfolioRealDrawdown: 0,
    },
  ];

  for (let m = 1; m <= simMonths; m += 1) {
    const point = series[startIdx + m];
    const cpiFactor = Math.pow(1 + params.inflationRate, m / 12);
    const out = stepSingleMonth({
      monthOffset: m,
      point,
      localPeakSp500,
      triggerLocalPeak,
      triggerLocalPeakDate,
      equities,
      cashReserve,
      undeployedCash,
      accountBalances,
      nonRegAcb,
      ytdTaxableIncomeReal,
      ytdNonRegInterestNominal,
      ytdNonRegDividendsNominal,
      ytdNonRegRealizedCapGainsNominal,
      realPeak,
      spendingScale,
      tranchesTriggered,
      reentryMonthsRemaining,
      reentrySpreadRemaining,
      reentrySpreadWaitMonths,
      drawdownExitArmed,
      hasReentered,
      dipBuyAthSellState,
      params,
      nasdaqLookup,
      income,
      onTrade: transactions
        ? (type, amountNominal, reason, detail, equitiesAfterNominal, cashAfterNominal, extra) => {
            if (type !== 'wait' && amountNominal <= 0.01) return;
            transactions.push({
              type,
              date: point.ym,
              ym: point.ym,
              amountNominal,
              amountReal: amountNominal / cpiFactor,
              equitiesNominal: equitiesAfterNominal,
              cashNominal: cashAfterNominal,
              equitiesReal: equitiesAfterNominal / cpiFactor,
              cashReal: cashAfterNominal / cpiFactor,
              sp500Close: point.close,
              reason,
              ...(detail ? { detail } : {}),
              ...(extra ?? {}),
            });
          }
        : undefined,
    });

    equities = out.equities;
    cashReserve = out.cashReserve;
    undeployedCash = out.undeployedCash;
    accountBalances = out.accountBalances;
    nonRegAcb = out.nonRegAcb;
    ytdTaxableIncomeReal = out.ytdTaxableIncomeReal;
    ytdNonRegInterestNominal = out.ytdNonRegInterestNominal;
    ytdNonRegDividendsNominal = out.ytdNonRegDividendsNominal;
    ytdNonRegRealizedCapGainsNominal = out.ytdNonRegRealizedCapGainsNominal;
    realPeak = out.realPeak;
    localPeakSp500 = out.localPeakSp500;
    triggerLocalPeak = out.triggerLocalPeak;
    triggerLocalPeakDate = out.triggerLocalPeakDate;
    spendingScale = out.spendingScale;
    tranchesTriggered = out.tranchesTriggered;
    reentryMonthsRemaining = out.reentryMonthsRemaining;
    reentrySpreadRemaining = out.reentrySpreadRemaining;
    reentrySpreadWaitMonths = out.reentrySpreadWaitMonths;
    drawdownExitArmed = out.drawdownExitArmed;
    hasReentered = out.hasReentered;
    dipBuyAthSellState = out.dipBuyAthSellState;

    const snap = out.snapshot;
    snapshots.push(snap);
    totalWithdrawnReal += snap.withdrawalReal;

    if (snap.totalNominal < minTotalNominal) {
      minTotalNominal = snap.totalNominal;
    }
    if (snap.totalReal < minTotalReal) {
      minTotalReal = snap.totalReal;
    }
    if (survived && !out.depleted && snap.totalReal < tightThreshold) {
      tightMonths += 1;
    }
    if (snap.portfolioRealDrawdown < maxRealPortfolioDrawdown) {
      maxRealPortfolioDrawdown = snap.portfolioRealDrawdown;
    }
    if (m <= 60 && snap.sp500Drawdown < maxSp500DrawdownY1to5) {
      maxSp500DrawdownY1to5 = snap.sp500Drawdown;
    }
    if (m <= 120 && snap.sp500Drawdown < maxSp500DrawdownY1to10) {
      maxSp500DrawdownY1to10 = snap.sp500Drawdown;
    }
    if (snap.portfolioRealDrawdown < -0.001) {
      currentUnderwater += 1;
      if (currentUnderwater > longestUnderwaterMonths) {
        longestUnderwaterMonths = currentUnderwater;
      }
    } else {
      currentUnderwater = 0;
    }

    if (out.depleted && survived) {
      survived = false;
      depletionYear = snap.yearNumber;
    }
  }

  if (transactions) {
    const lastPt = series[startIdx + simMonths];
    flushIncomeEvents(
      income,
      makeStubRecorder(
        transactions,
        lastPt.ym,
        lastPt.ym,
        lastPt.close,
        Math.pow(1 + params.inflationRate, simMonths / 12),
        accountBalances,
        cashReserve,
      ),
      equities,
      undeployedCash,
      true,
    );
  }

  const lastSnap = snapshots[snapshots.length - 1];

  return {
    startYm: startPoint.ym,
    startYear: startPoint.year,
    endYm: lastSnap.ym,
    yearsSimulated: Number((simMonths / 12).toFixed(1)),
    isPartial,
    survived,
    depletionYear,
    startingTotalCad,
    startingInvestableCad,
    endingTotalNominal: lastSnap.totalNominal,
    endingTotalReal: lastSnap.totalReal,
    minTotalNominal,
    minTotalReal,
    tightMonths: Number(tightMonths.toFixed(2)),
    maxRealPortfolioDrawdown,
    maxSp500DrawdownY1to5,
    maxSp500DrawdownY1to10,
    longestUnderwaterMonths,
    totalWithdrawnReal,
    snapshots,
    ...(transactions ? { transactions } : {}),
  };
}

export function runHistoricalGauntlet(
  series: MonthlyPoint[],
  params: SimulationParams,
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
): GauntletSummary {
  const completeCohorts: CohortResult[] = [];
  const partialCohorts: CohortResult[] = [];

  // Sample January of each year (or first month of 1928) so each calendar year is represented once
  const seenYears = new Set<number>();
  for (let i = 0; i < series.length - 12; i += 1) {
    const pt = series[i];
    if (pt.year < 1928) continue;
    if (seenYears.has(pt.year)) continue;
    seenYears.add(pt.year);

    const result = simulateCohort(series, i, params, dailySeries, { nasdaqLookup });
    if (result.isPartial && !params.includePartialHorizon) {
      partialCohorts.push(result);
    } else {
      completeCohorts.push(result);
    }
  }

  const survivalCount = completeCohorts.filter((c) => c.survived).length;
  const totalCompleteCount = completeCohorts.length;
  const survivalRate = totalCompleteCount > 0 ? survivalCount / totalCompleteCount : 0;

  const sortedReal = completeCohorts
    .map((c) => c.endingTotalReal)
    .sort((a, b) => a - b);
  const sortedNominal = completeCohorts
    .map((c) => c.endingTotalNominal)
    .sort((a, b) => a - b);

  const failedYears = completeCohorts
    .map((c) => c.depletionYear)
    .filter((y): y is number => y !== null);

  return {
    completeCohorts,
    partialCohorts,
    survivalCount,
    totalCompleteCount,
    survivalRate,
    medianEndingReal: percentile(sortedReal, 0.5),
    p10EndingReal: percentile(sortedReal, 0.1),
    worstEndingReal: sortedReal[0] ?? 0,
    medianEndingNominal: percentile(sortedNominal, 0.5),
    p10EndingNominal: percentile(sortedNominal, 0.1),
    worstEndingNominal: sortedNominal[0] ?? 0,
    worstDepletionYear: failedYears.length > 0 ? Math.min(...failedYears) : null,
  };
}

export interface StrategyPresetDefinition {
  id: string;
  label: string;
  description: string;
  patch: Partial<SimulationParams>;
}

export const STRATEGY_PRESETS: StrategyPresetDefinition[] = [
  {
    id: 'lump_fixed',
    label: 'Lump Sum + Fixed',
    description: '100% immediate deployment; fixed inflation-adjusted spending; cash reserve as last-resort backstop.',
    patch: {
      deploymentStrategy: 'lump_sum',
      withdrawalStrategy: 'fixed',
      cashReserveMode: 'dynamic_bucket',
      marketTimingStrategy: 'buy_and_hold',
    },
  },
  {
    id: 'dca_fixed',
    label: '24-Mo DCA + Fixed',
    description: 'Equity sleeve deployed over 24 months; fixed inflation-adjusted spending.',
    patch: {
      deploymentStrategy: 'dca',
      dcaMonths: 24,
      withdrawalStrategy: 'fixed',
      cashReserveMode: 'dynamic_bucket',
      marketTimingStrategy: 'buy_and_hold',
    },
  },
  {
    id: 'spend_first',
    label: 'Spend 5-Yr Cash First',
    description: 'Lump Sum investable pool compounds untouched in Years 1–5 while spending down the cash reserve.',
    patch: {
      deploymentStrategy: 'lump_sum',
      withdrawalStrategy: 'fixed',
      cashReserveMode: 'spend_first',
      marketTimingStrategy: 'buy_and_hold',
    },
  },
  {
    id: 'cash_bucket_shield',
    label: '5-Yr Volatility Bucket',
    description: 'Lump Sum + draw from cash reserve when S&P 500 is down ≥10% from peak; refill on recovery.',
    patch: {
      deploymentStrategy: 'lump_sum',
      withdrawalStrategy: 'cash_bucket',
      cashReserveMode: 'dynamic_bucket',
      marketTimingStrategy: 'buy_and_hold',
    },
  },
  {
    id: 'glidepath_guardrails',
    label: 'Glidepath + Bucket & Guardrails',
    description: 'Start defensive (40%→75% over 10y) + Volatility Cash Bucket + 15% Bear-Market Guardrails.',
    patch: {
      deploymentStrategy: 'glidepath',
      withdrawalStrategy: 'cash_bucket_guardrails',
      cashReserveMode: 'dynamic_bucket',
      marketTimingStrategy: 'buy_and_hold',
    },
  },
  {
    id: 'drawdown_exit',
    label: 'Sell -10% ATH → Timed Re-Entry',
    description: 'Sell all equities & bonds on a -10% S&P 500 ATH drop; sit in cash and buy back after N months.',
    patch: {
      deploymentStrategy: 'lump_sum',
      withdrawalStrategy: 'fixed',
      cashReserveMode: 'dynamic_bucket',
      marketTimingStrategy: 'drawdown_exit',
    },
  },
  {
    id: 'dip_buy_ath_sell',
    label: 'Dip Buy (-15/-30/-40) → ATH Sell (+15/+30/+40)',
    description: 'Sit in cash; buy 20%/40%/40% at -15%/-30%/-40% from ATH; sell 20%/30%/all at +15%/+30%/+40% above prior ATH.',
    patch: {
      deploymentStrategy: 'lump_sum',
      withdrawalStrategy: 'fixed',
      cashReserveMode: 'dynamic_bucket',
      marketTimingStrategy: 'dip_buy_ath_sell',
    },
  },
];

export function compareStrategies(
  series: MonthlyPoint[],
  baseParams: SimulationParams,
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
): StrategyComparisonRow[] {
  return STRATEGY_PRESETS.map((preset) => {
    const gauntlet = runHistoricalGauntlet(
      series,
      {
        ...baseParams,
        ...preset.patch,
      },
      dailySeries,
      nasdaqLookup,
    );
    const drawdowns = gauntlet.completeCohorts
      .map((c) => c.maxRealPortfolioDrawdown)
      .sort((a, b) => a - b);

    const dropPctLabel = Math.round(baseParams.drawdownExitDropPct * 100);
    const spreadStepPart =
      baseParams.drawdownExitSpreadStepMonths > 1
        ? `@${baseParams.drawdownExitSpreadStepMonths}m`
        : '';
    const spreadSuffix =
      getDrawdownExitTotalTranches(baseParams) > 1
        ? ` (${baseParams.drawdownExitSpreadMonths}m${spreadStepPart} spread)`
        : '';
    const label =
      preset.id === 'drawdown_exit'
        ? `Sell -${dropPctLabel}% ATH → ${baseParams.drawdownExitReentryMonths}-Mo Re-Entry${spreadSuffix}`
        : preset.label;

    return {
      id: preset.id,
      label,
      description: preset.description,
      survivalRate: gauntlet.survivalRate,
      survivalCount: gauntlet.survivalCount,
      totalCompleteCount: gauntlet.totalCompleteCount,
      medianEndingReal: gauntlet.medianEndingReal,
      p10EndingReal: gauntlet.p10EndingReal,
      worstEndingReal: gauntlet.worstEndingReal,
      worstDepletionYear: gauntlet.worstDepletionYear,
      medianMaxDrawdown: percentile(drawdowns, 0.5),
    };
  });
}

function formatDeploymentLabel(
  deploymentStrategy: DeploymentStrategy,
  baseParams: SimulationParams,
): string {
  const waitSuffix =
    deploymentStrategy !== 'all_cash' && baseParams.initialWaitMonths > 0
      ? `, wait ${baseParams.initialWaitMonths}m`
      : '';
  switch (deploymentStrategy) {
    case 'lump_sum':
      return `Lump Sum to Target${waitSuffix}`;
    case 'all_cash':
      return 'Hold Current Allocation';
    case 'dca':
      return `DCA to Target (${baseParams.dcaMonths}m${baseParams.dcaStepMonths > 1 ? `/${baseParams.dcaStepMonths}m` : ''}${waitSuffix})`;
    case 'drawdown_tranches':
      return `DCA + Dip Accel (${Math.round(baseParams.day1EquityPct * 100)}% Day 1, ${baseParams.dcaMonths}m${baseParams.dcaStepMonths > 1 ? `/${baseParams.dcaStepMonths}m` : ''}${waitSuffix})`;
    case 'glidepath':
      return `Glidepath (${Math.round(baseParams.day1EquityPct * 100)}%→${Math.round(baseParams.equityTargetPct * 100)}%, ${baseParams.glidepathYears}y${waitSuffix})`;
  }
}

function formatMarketTimingLabel(
  marketTimingStrategy: MarketTimingStrategy,
  baseParams: SimulationParams,
): string {
  switch (marketTimingStrategy) {
    case 'buy_and_hold':
      return 'Buy & Hold';
    case 'drawdown_exit': {
      const dropPctLabel = Math.round(baseParams.drawdownExitDropPct * 100);
      const spreadStepPart =
        baseParams.drawdownExitSpreadStepMonths > 1
          ? `@${baseParams.drawdownExitSpreadStepMonths}m`
          : '';
      const spreadPart =
        getDrawdownExitTotalTranches(baseParams) > 1
          ? `/${baseParams.drawdownExitSpreadMonths}m${spreadStepPart} spread`
          : '';
      return `Sell -${dropPctLabel}% ATH (${baseParams.drawdownExitReentryMonths}m${spreadPart})`;
    }
    case 'dip_buy_ath_sell':
      return 'Dip Buy (-15/-30/-40%) → ATH Sell (+15/+30/+40%)';
  }
}

export function buildDeploymentCombinationConfigs(
  baseParams: SimulationParams,
): DeploymentCombinationConfig[] {
  const deployments: DeploymentStrategy[] = [
    'lump_sum',
    'all_cash',
    'dca',
    'drawdown_tranches',
    'glidepath',
  ];
  const timings: MarketTimingStrategy[] = ['buy_and_hold', 'drawdown_exit'];

  const configs: DeploymentCombinationConfig[] = [];
  for (const marketTimingStrategy of timings) {
    for (const deploymentStrategy of deployments) {
      configs.push({
        id: `${deploymentStrategy}__${marketTimingStrategy}`,
        label: `${formatDeploymentLabel(deploymentStrategy, baseParams)} + ${formatMarketTimingLabel(marketTimingStrategy, baseParams)}`,
        deploymentStrategy,
        marketTimingStrategy,
        params: {
          ...baseParams,
          deploymentStrategy,
          marketTimingStrategy,
        },
      });
    }
  }

  configs.push({
    id: 'dip_buy_ath_sell',
    label: formatMarketTimingLabel('dip_buy_ath_sell', baseParams),
    deploymentStrategy: 'lump_sum',
    marketTimingStrategy: 'dip_buy_ath_sell',
    params: {
      ...baseParams,
      deploymentStrategy: 'lump_sum',
      marketTimingStrategy: 'dip_buy_ath_sell',
    },
  });

  return configs;
}

export function getAvailableStartYears(series: MonthlyPoint[]): number[] {
  const years: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < series.length - 12; i += 1) {
    const pt = series[i];
    if (pt.year < 1928) continue;
    if (seen.has(pt.year)) continue;
    seen.add(pt.year);
    years.push(pt.year);
  }
  return years;
}

function findStartIndexForYear(series: MonthlyPoint[], year: number): number {
  const exact = series.findIndex((p) => p.year === year);
  if (exact >= 0) return exact;
  const after = series.findIndex((p) => p.year >= year);
  return after >= 0 ? after : 0;
}

export const DEFAULT_OPTIMIZER_PRIORITY: OptimizerPriorityMetric[] = [
  'wealth',
  'min_tight_years',
];

export function getAllStartIndices(
  series: MonthlyPoint[],
  minYear = 1928,
): number[] {
  const indices: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < series.length - 12; i += 1) {
    const pt = series[i];
    if (pt.year < minYear) continue;
    if (seen.has(pt.year)) continue;
    seen.add(pt.year);
    indices.push(i);
  }
  return indices;
}

export function getCompleteStartIndices(
  series: MonthlyPoint[],
  horizonYears: number,
  minYear = 1928,
): number[] {
  const targetMonths = Math.max(12, Math.round(horizonYears * 12));
  const indices: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < series.length - 12; i += 1) {
    const pt = series[i];
    if (pt.year < minYear) continue;
    if (seen.has(pt.year)) continue;
    seen.add(pt.year);
    if (series.length - 1 - i >= targetMonths) {
      indices.push(i);
    }
  }
  return indices;
}

function aggregateAllYearsCohorts(
  meta: {
    id: string;
    label: string;
    deploymentStrategy: DeploymentStrategy;
    marketTimingStrategy: MarketTimingStrategy;
  },
  cohorts: CohortResult[],
  paramsPatch?: Partial<SimulationParams>,
): YearStrategyResult {
  const cohortCount = cohorts.length;
  const survivalCount = cohorts.filter((c) => c.survived).length;
  const survived = cohortCount > 0 && survivalCount === cohortCount;
  const survivalRate = cohortCount > 0 ? survivalCount / cohortCount : 0;

  let sumEndingReal = 0;
  let sumEndingNominal = 0;
  let sumMinReal = 0;
  let sumTightMonths = 0;
  let sumMaxDd = 0;
  let sumUnderwater = 0;
  let minDepletionYear: number | null = null;

  for (const c of cohorts) {
    sumEndingReal += c.endingTotalReal;
    sumEndingNominal += c.endingTotalNominal;
    sumMinReal += c.minTotalReal;
    sumTightMonths += c.tightMonths;
    sumMaxDd += c.maxRealPortfolioDrawdown;
    sumUnderwater += c.longestUnderwaterMonths;
    if (
      !c.survived &&
      c.depletionYear !== null &&
      (minDepletionYear === null || c.depletionYear < minDepletionYear)
    ) {
      minDepletionYear = c.depletionYear;
    }
  }

  const denom = cohortCount > 0 ? cohortCount : 1;
  return {
    id: meta.id,
    label: meta.label,
    deploymentStrategy: meta.deploymentStrategy,
    marketTimingStrategy: meta.marketTimingStrategy,
    startYm: cohorts[0]?.startYm ?? '',
    endYm: cohorts[cohorts.length - 1]?.endYm ?? '',
    yearsSimulated: cohorts[0]?.yearsSimulated ?? 0,
    isPartial: false,
    survived,
    depletionYear: survived ? null : minDepletionYear,
    endingTotalReal: sumEndingReal / denom,
    endingTotalNominal: sumEndingNominal / denom,
    minTotalReal: sumMinReal / denom,
    tightMonths: sumTightMonths / denom,
    maxRealPortfolioDrawdown: sumMaxDd / denom,
    longestUnderwaterMonths: sumUnderwater / denom,
    survivalCount,
    cohortCount,
    survivalRate,
    ...(paramsPatch ? { paramsPatch } : {}),
  };
}

export function evaluateStrategiesAcrossAllYears(
  series: MonthlyPoint[],
  baseParams: SimulationParams,
  indexScope: GridIndexScope = 'sp500',
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
  rankingPriority: readonly OptimizerPriorityMetric[] = DEFAULT_OPTIMIZER_PRIORITY,
  startYear?: number,
): YearStrategySummary {
  const minAllowedYear = indexScope === 'sp500' ? 1928 : 1971;
  const effectiveStartYear = Math.max(
    minAllowedYear,
    startYear ?? minAllowedYear,
  );
  const startIndices = baseParams.includePartialHorizon
    ? getAllStartIndices(series, effectiveStartYear)
    : getCompleteStartIndices(series, baseParams.horizonYears, effectiveStartYear);
  const configs = buildDeploymentCombinationConfigs(baseParams);

  const results: YearStrategyResult[] =
    startIndices.length === 0
      ? []
      : configs.map((cfg) => {
          const cohorts = startIndices.map((idx) =>
            simulateCohort(series, idx, cfg.params, dailySeries, {
              nasdaqLookup,
            }),
          );
          return aggregateAllYearsCohorts(
            {
              id: cfg.id,
              label: cfg.label,
              deploymentStrategy: cfg.deploymentStrategy,
              marketTimingStrategy: cfg.marketTimingStrategy,
            },
            cohorts,
            {
              deploymentStrategy: cfg.deploymentStrategy,
              marketTimingStrategy: cfg.marketTimingStrategy,
            },
          );
        });

  const surviving = results
    .filter((r) => r.survived)
    .sort((a, b) => sortSurvivingResults(a, b, rankingPriority));
  const depleted = results.filter((r) => !r.survived).sort(sortDepletedResults);

  const firstStart = startIndices.length > 0 ? series[startIndices[0]] : null;
  const lastStart =
    startIndices.length > 0 ? series[startIndices[startIndices.length - 1]] : null;
  const eraLabel =
    firstStart && lastStart
      ? `All Eras (${firstStart.year}–${lastStart.year}, ${startIndices.length} cohorts${baseParams.includePartialHorizon ? ', incl. partial' : ''})`
      : `No eras available from ${effectiveStartYear}`;

  return {
    year: firstStart?.year ?? effectiveStartYear,
    startYm: firstStart?.ym ?? `${effectiveStartYear}-01`,
    endYm: results[0]?.endYm ?? '',
    eraLabel,
    yearsSimulated: results[0]?.yearsSimulated ?? baseParams.horizonYears,
    isPartial: false,
    evaluationScope: 'all_years',
    cohortCount: startIndices.length,
    totalCount: results.length,
    survivedCount: surviving.length,
    bestStrategy: surviving[0] ?? null,
    surviving,
    depleted,
  };
}

export function evaluateStrategiesForYear(
  series: MonthlyPoint[],
  year: number,
  baseParams: SimulationParams,
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
  rankingPriority: readonly OptimizerPriorityMetric[] = DEFAULT_OPTIMIZER_PRIORITY,
): YearStrategySummary {
  const startIdx = findStartIndexForYear(series, year);
  const startPt = series[startIdx];
  const configs = buildDeploymentCombinationConfigs(baseParams);

  const results: YearStrategyResult[] = configs.map((cfg) => {
    const cohort = simulateCohort(series, startIdx, cfg.params, dailySeries, {
      nasdaqLookup,
    });
    return {
      id: cfg.id,
      label: cfg.label,
      deploymentStrategy: cfg.deploymentStrategy,
      marketTimingStrategy: cfg.marketTimingStrategy,
      startYm: cohort.startYm,
      endYm: cohort.endYm,
      yearsSimulated: cohort.yearsSimulated,
      isPartial: cohort.isPartial,
      survived: cohort.survived,
      depletionYear: cohort.depletionYear,
      endingTotalReal: cohort.endingTotalReal,
      endingTotalNominal: cohort.endingTotalNominal,
      minTotalReal: cohort.minTotalReal,
      tightMonths: cohort.tightMonths,
      maxRealPortfolioDrawdown: cohort.maxRealPortfolioDrawdown,
      longestUnderwaterMonths: cohort.longestUnderwaterMonths,
      paramsPatch: {
        deploymentStrategy: cfg.deploymentStrategy,
        marketTimingStrategy: cfg.marketTimingStrategy,
      },
    };
  });

  const surviving = results
    .filter((r) => r.survived)
    .sort((a, b) => sortSurvivingResults(a, b, rankingPriority));
  const depleted = results.filter((r) => !r.survived).sort(sortDepletedResults);

  const sample = results[0];
  return {
    year: startPt.year,
    startYm: sample?.startYm ?? startPt.ym,
    endYm: sample?.endYm ?? startPt.ym,
    eraLabel: describeHistoricalEra(startPt.year, startPt.ym),
    yearsSimulated: sample?.yearsSimulated ?? 0,
    isPartial: sample?.isPartial ?? false,
    totalCount: results.length,
    survivedCount: surviving.length,
    bestStrategy: surviving[0] ?? null,
    surviving,
    depleted,
  };
}

export function sortSurvivingResults(
  a: YearStrategyResult,
  b: YearStrategyResult,
  priority: readonly OptimizerPriorityMetric[] = DEFAULT_OPTIMIZER_PRIORITY,
): number {
  for (const metric of priority) {
    if (metric === 'wealth') {
      if (b.endingTotalReal !== a.endingTotalReal) {
        return b.endingTotalReal - a.endingTotalReal;
      }
    } else if (metric === 'min_tight_years') {
      const aTight = a.tightMonths ?? 0;
      const bTight = b.tightMonths ?? 0;
      if (aTight !== bTight) {
        return aTight - bTight;
      }
    }
  }
  if (b.minTotalReal !== a.minTotalReal) {
    return b.minTotalReal - a.minTotalReal;
  }
  return b.maxRealPortfolioDrawdown - a.maxRealPortfolioDrawdown;
}

export function sortDepletedResults(a: YearStrategyResult, b: YearStrategyResult): number {
  if (a.survivalRate !== undefined || b.survivalRate !== undefined) {
    const aRate = a.survivalRate ?? 0;
    const bRate = b.survivalRate ?? 0;
    if (bRate !== aRate) {
      return bRate - aRate;
    }
  }
  const aYear = a.depletionYear ?? -1;
  const bYear = b.depletionYear ?? -1;
  if (bYear !== aYear) {
    return bYear - aYear;
  }
  return b.maxRealPortfolioDrawdown - a.maxRealPortfolioDrawdown;
}

export interface GridSearchEntry {
  id: string;
  label: string;
  deploymentStrategy: DeploymentStrategy;
  marketTimingStrategy: MarketTimingStrategy;
  patch: Partial<SimulationParams>;
}

function formatGridEntryLabel(p: SimulationParams): string {
  const eqPct = Math.round(p.equityTargetPct * 100);
  const day1Pct = Math.round(p.day1EquityPct * 100);
  const ndxPct = Math.round(p.nasdaqEquityPct * 100);
  const splitTag =
    ndxPct === 0
      ? ''
      : ndxPct === 100
        ? ' [100% NDX]'
        : ` [${100 - ndxPct}/${ndxPct} S&P/NDX]`;

  const waitTag =
    p.deploymentStrategy !== 'all_cash' && p.initialWaitMonths > 0
      ? `, wait ${p.initialWaitMonths}m`
      : '';
  let depLabel: string;
  switch (p.deploymentStrategy) {
    case 'lump_sum':
      depLabel = `Lump Sum (${eqPct}% Eq${waitTag})`;
      break;
    case 'all_cash':
      depLabel = `Hold Current`;
      break;
    case 'dca':
      depLabel = `DCA (${day1Pct}%→${eqPct}%, ${p.dcaMonths}m${p.dcaStepMonths > 1 ? `/${p.dcaStepMonths}m` : ''}${waitTag})`;
      break;
    case 'drawdown_tranches':
      depLabel = `DCA+Dip (${day1Pct}%→${eqPct}%, ${p.dcaMonths}m${p.dcaStepMonths > 1 ? `/${p.dcaStepMonths}m` : ''}${waitTag})`;
      break;
    case 'glidepath':
      depLabel = `Glidepath (${day1Pct}%→${eqPct}%, ${p.glidepathYears}y/${p.glidepathStepMonths}m${waitTag})`;
      break;
  }

  const rebTag =
    eqPct > 0 &&
    eqPct < 100 &&
    p.marketTimingStrategy !== 'dip_buy_ath_sell' &&
    !(p.deploymentStrategy === 'all_cash' && p.marketTimingStrategy === 'buy_and_hold')
      ? p.rebalanceMode === 'annual'
        ? ' · Annual Reb'
        : p.rebalanceMode === 'threshold'
          ? ' · 5% Drift'
          : ' · No Reb'
      : '';

  if (p.marketTimingStrategy === 'buy_and_hold') {
    const showSplit = !(p.deploymentStrategy === 'all_cash' && p.currentEquityPct <= 0);
    return `${depLabel}${showSplit ? splitTag : ''}${rebTag} + Buy & Hold`;
  }

  const idx = p.athTriggerIndex === 'nasdaq' ? 'NDX' : 'S&P';
  const ref = p.drawdownReference === 'local_peak' ? 'Peak' : 'ATH';

  if (p.marketTimingStrategy === 'dip_buy_ath_sell') {
    return `Dip Buy (-15/-30/-40%) → ${ref} Sell (${eqPct}% Eq${splitTag}, ${idx})`;
  }

  const dropPct = Math.round(p.drawdownExitDropPct * 100);
  const spreadStepPart =
    p.drawdownExitSpreadStepMonths > 1
      ? `@${p.drawdownExitSpreadStepMonths}m`
      : '';
  const spreadPart =
    getDrawdownExitTotalTranches(p) > 1
      ? `/${p.drawdownExitSpreadMonths}m${spreadStepPart}`
      : '';
  return `${depLabel}${splitTag}${rebTag} + Sell -${dropPct}% ${ref} (${p.drawdownExitReentryMonths}m${spreadPart}, ${idx})`;
}

export function buildDeploymentGridEntries(
  baseParams: SimulationParams,
  year: number,
  indexScope: GridIndexScope = 'both',
): GridSearchEntry[] {
  const entries: GridSearchEntry[] = [];
  const seen = new Set<string>();

  const addEntry = (patch: Partial<SimulationParams>) => {
    const merged: SimulationParams = { ...baseParams, ...patch };
    const dep = merged.deploymentStrategy;
    const timing = merged.marketTimingStrategy;

    // Canonical deduplication key covering only sliders relevant to this (dep, timing) pair
    const parts: string[] = [timing];
    if (timing !== 'dip_buy_ath_sell') {
      parts.push(dep);
    }
    if (dep !== 'all_cash' || timing !== 'buy_and_hold') {
      parts.push(`eq:${Math.round(merged.equityTargetPct * 100)}`);
    }
    if (!(dep === 'all_cash' && timing === 'buy_and_hold' && merged.currentEquityPct <= 0)) {
      parts.push(`ndx:${Math.round(merged.nasdaqEquityPct * 100)}`);
    }
    if (
      merged.equityTargetPct > 0 &&
      merged.equityTargetPct < 1 &&
      timing !== 'dip_buy_ath_sell' &&
      !(dep === 'all_cash' && timing === 'buy_and_hold')
    ) {
      parts.push(`reb:${merged.rebalanceMode}`);
    }
    if (timing !== 'dip_buy_ath_sell' && dep !== 'all_cash') {
      parts.push(`iw:${merged.initialWaitMonths}`);
    }
    if (
      timing !== 'dip_buy_ath_sell' &&
      (dep === 'dca' || dep === 'drawdown_tranches' || dep === 'glidepath')
    ) {
      parts.push(`d1:${Math.round(merged.day1EquityPct * 100)}`);
    }
    if (timing !== 'dip_buy_ath_sell' && (dep === 'dca' || dep === 'drawdown_tranches')) {
      parts.push(`dca:${merged.dcaMonths}`, `dcas:${merged.dcaStepMonths}`);
    }
    if (timing !== 'dip_buy_ath_sell' && dep === 'glidepath') {
      parts.push(`gy:${merged.glidepathYears}`, `gs:${merged.glidepathStepMonths}`);
    }
    if (timing !== 'buy_and_hold') {
      parts.push(`idx:${merged.athTriggerIndex}`, `ref:${merged.drawdownReference}`);
    }
    if (timing === 'drawdown_exit') {
      const totalTranches = getDrawdownExitTotalTranches(merged);
      parts.push(
        `drop:${Math.round(merged.drawdownExitDropPct * 100)}`,
        `wait:${merged.drawdownExitReentryMonths}`,
        ...(totalTranches <= 1
          ? ['spr:1']
          : [
              `spr:${merged.drawdownExitSpreadMonths}`,
              `sprs:${merged.drawdownExitSpreadStepMonths}`,
            ]),
      );
    }

    const key = parts.join('|');
    if (seen.has(key)) return;
    seen.add(key);

    entries.push({
      id: `grid_${entries.length}_${key}`,
      label: formatGridEntryLabel(merged),
      deploymentStrategy: dep,
      marketTimingStrategy: timing,
      patch,
    });
  };

  const p1NdxPct =
    indexScope === 'sp500'
      ? 0
      : indexScope === 'nasdaq'
        ? 1
        : baseParams.nasdaqEquityPct;
  const p1TriggerIdx: AthTriggerIndex =
    indexScope === 'sp500'
      ? 'sp500'
      : indexScope === 'nasdaq'
        ? 'nasdaq'
        : baseParams.athTriggerIndex;

  // Phase 1: Always evaluate the user's current slider values first (11 baseline combos)
  for (const cfg of buildDeploymentCombinationConfigs(baseParams)) {
    addEntry({
      deploymentStrategy: cfg.deploymentStrategy,
      marketTimingStrategy: cfg.marketTimingStrategy,
      equityTargetPct: baseParams.equityTargetPct,
      nasdaqEquityPct: p1NdxPct,
      rebalanceMode: baseParams.rebalanceMode,
      initialWaitMonths: baseParams.initialWaitMonths,
      day1EquityPct: baseParams.day1EquityPct,
      dcaMonths: baseParams.dcaMonths,
      dcaStepMonths: baseParams.dcaStepMonths,
      glidepathYears: baseParams.glidepathYears,
      glidepathStepMonths: baseParams.glidepathStepMonths,
      drawdownExitDropPct: baseParams.drawdownExitDropPct,
      drawdownExitReentryMonths: baseParams.drawdownExitReentryMonths,
      drawdownExitSpreadMonths: baseParams.drawdownExitSpreadMonths,
      drawdownExitSpreadStepMonths: baseParams.drawdownExitSpreadStepMonths,
      athTriggerIndex: p1TriggerIdx,
      drawdownReference: baseParams.drawdownReference,
    });
  }

  const allEquityTargets = Array.from({ length: 21 }, (_, i) => Number((i * 0.05).toFixed(2)));
  const athIndices: AthTriggerIndex[] =
    indexScope === 'sp500'
      ? ['sp500']
      : indexScope === 'nasdaq'
        ? ['nasdaq']
        : year >= 1971
          ? ['sp500', 'nasdaq']
          : ['sp500'];
  const peakRefs: DrawdownReference[] = ['ath', 'local_peak'];
  const p2Splits =
    indexScope === 'sp500'
      ? [0]
      : indexScope === 'nasdaq'
        ? [1]
        : year >= 1971
          ? [0, 0.25, 0.5, 0.75, 1.0]
          : [0];
  const p34Splits =
    indexScope === 'sp500'
      ? [0]
      : indexScope === 'nasdaq'
        ? [1]
        : year >= 1971
          ? [0, 0.5, 1.0]
          : [0];
  const allRebModes: RebalanceMode[] = ['annual', 'threshold', 'none'];
  const getRebModes = (eqPct: number): RebalanceMode[] =>
    eqPct > 0 && eqPct < 1 ? allRebModes : [baseParams.rebalanceMode];
  const getP4RebModes = (eqPct: number): RebalanceMode[] =>
    eqPct > 0 && eqPct < 1 ? ['annual', 'none'] : [baseParams.rebalanceMode];

  // Phase 2: Buy & Hold + Dip Buy -> ATH Sell across all relevant sliders
  const lumpSumWaitOptions = [0, 1, 2, 3, 4, 5, 6];
  for (const equityTargetPct of allEquityTargets) {
    for (const nasdaqEquityPct of p2Splits) {
      for (const rebalanceMode of getRebModes(equityTargetPct)) {
        for (const initialWaitMonths of lumpSumWaitOptions) {
          addEntry({
            deploymentStrategy: 'lump_sum',
            marketTimingStrategy: 'buy_and_hold',
            equityTargetPct,
            nasdaqEquityPct,
            rebalanceMode,
            initialWaitMonths,
          });
        }
      }
    }
  }
  for (const nasdaqEquityPct of p2Splits) {
    addEntry({
      deploymentStrategy: 'all_cash',
      marketTimingStrategy: 'buy_and_hold',
      nasdaqEquityPct,
    });
  }
  for (const equityTargetPct of allEquityTargets) {
    for (const nasdaqEquityPct of p2Splits) {
      for (const athTriggerIndex of athIndices) {
        for (const drawdownReference of peakRefs) {
          addEntry({
            deploymentStrategy: 'lump_sum',
            marketTimingStrategy: 'dip_buy_ath_sell',
            equityTargetPct,
            nasdaqEquityPct,
            athTriggerIndex,
            drawdownReference,
          });
        }
      }
    }
  }

  const dcaEqTargets = [0.2, 0.4, 0.6, 0.75, 0.8, 1.0];
  const day1Options = [0, 0.2, 0.4, 0.6, 0.8, 1.0];
  const dcaWindowOptions = [6, 12, 24, 36, 48];
  const dcaStepOptions = [1, 3, 6, 12];
  const p2WaitOptions = [0, 3, 6];
  for (const dep of ['dca', 'drawdown_tranches'] as const) {
    for (const equityTargetPct of dcaEqTargets) {
      for (const nasdaqEquityPct of p34Splits) {
        for (const rebalanceMode of getRebModes(equityTargetPct)) {
          for (const initialWaitMonths of p2WaitOptions) {
            for (const day1EquityPct of day1Options) {
              for (const dcaMonths of dcaWindowOptions) {
                for (const dcaStepMonths of dcaStepOptions) {
                  if (dcaStepMonths > dcaMonths) continue;
                  addEntry({
                    deploymentStrategy: dep,
                    marketTimingStrategy: 'buy_and_hold',
                    equityTargetPct,
                    nasdaqEquityPct,
                    rebalanceMode,
                    initialWaitMonths,
                    day1EquityPct,
                    dcaMonths,
                    dcaStepMonths,
                  });
                }
              }
            }
          }
        }
      }
    }
  }

  const glideYearsOptions = [3, 5, 10, 15, 20];
  const glideStepsOptions = [1, 3, 6, 12];
  for (const equityTargetPct of dcaEqTargets) {
    for (const nasdaqEquityPct of p34Splits) {
      for (const rebalanceMode of getRebModes(equityTargetPct)) {
        for (const initialWaitMonths of p2WaitOptions) {
          for (const day1EquityPct of day1Options) {
            for (const glidepathYears of glideYearsOptions) {
              for (const glidepathStepMonths of glideStepsOptions) {
                addEntry({
                  deploymentStrategy: 'glidepath',
                  marketTimingStrategy: 'buy_and_hold',
                  equityTargetPct,
                  nasdaqEquityPct,
                  rebalanceMode,
                  initialWaitMonths,
                  day1EquityPct,
                  glidepathYears,
                  glidepathStepMonths,
                });
              }
            }
          }
        }
      }
    }
  }

  // Phase 3: Lump Sum & Hold Current with Drawdown Exit across exit sliders
  const exitEqTargets = [0.2, 0.4, 0.6, 0.8, 1.0];
  const exitDrops = [0.05, 0.1, 0.15, 0.2, 0.3, 0.4];
  const exitWaits = [1, 3, 6, 12, 24, 36];
  const exitSpreadPairs: Array<[number, number]> = [
    [1, 1],
    [6, 1],
    [6, 3],
    [12, 1],
    [12, 3],
    [12, 6],
  ];
  for (const dep of ['lump_sum', 'all_cash'] as const) {
    const p3Waits = dep === 'lump_sum' ? [0, 3, 6] : [0];
    for (const equityTargetPct of exitEqTargets) {
      for (const nasdaqEquityPct of p34Splits) {
        for (const rebalanceMode of getRebModes(equityTargetPct)) {
          for (const initialWaitMonths of p3Waits) {
            for (const drawdownExitDropPct of exitDrops) {
              for (const drawdownExitReentryMonths of exitWaits) {
                for (const [drawdownExitSpreadMonths, drawdownExitSpreadStepMonths] of exitSpreadPairs) {
                  for (const athTriggerIndex of athIndices) {
                    for (const drawdownReference of peakRefs) {
                      addEntry({
                        deploymentStrategy: dep,
                        marketTimingStrategy: 'drawdown_exit',
                        equityTargetPct,
                        nasdaqEquityPct,
                        rebalanceMode,
                        initialWaitMonths,
                        drawdownExitDropPct,
                        drawdownExitReentryMonths,
                        drawdownExitSpreadMonths,
                        drawdownExitSpreadStepMonths,
                        athTriggerIndex,
                        drawdownReference,
                      });
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // Phase 4: DCA, DCA+Dip, Glidepath with Drawdown Exit
  const p4EqTargets = [0.4, 0.6, 0.8, 1.0];
  const p4Day1Options = [0, 0.4, 0.8];
  const p4Drops = [0.1, 0.2, 0.3];
  const p4Waits = [3, 6, 12];
  const p4InitialWaits = [0, 6];
  const p4SpreadPairs: Array<[number, number]> = [
    [1, 1],
    [6, 1],
    [6, 3],
  ];
  for (const dep of ['dca', 'drawdown_tranches'] as const) {
    for (const equityTargetPct of p4EqTargets) {
      for (const nasdaqEquityPct of p34Splits) {
        for (const rebalanceMode of getP4RebModes(equityTargetPct)) {
          for (const initialWaitMonths of p4InitialWaits) {
            for (const day1EquityPct of p4Day1Options) {
              for (const dcaMonths of [12, 24, 48]) {
                for (const dcaStepMonths of [1, 12]) {
                  for (const drawdownExitDropPct of p4Drops) {
                    for (const drawdownExitReentryMonths of p4Waits) {
                      for (const [drawdownExitSpreadMonths, drawdownExitSpreadStepMonths] of p4SpreadPairs) {
                        for (const athTriggerIndex of athIndices) {
                          for (const drawdownReference of peakRefs) {
                            addEntry({
                              deploymentStrategy: dep,
                              marketTimingStrategy: 'drawdown_exit',
                              equityTargetPct,
                              nasdaqEquityPct,
                              rebalanceMode,
                              initialWaitMonths,
                              day1EquityPct,
                              dcaMonths,
                              dcaStepMonths,
                              drawdownExitDropPct,
                              drawdownExitReentryMonths,
                              drawdownExitSpreadMonths,
                              drawdownExitSpreadStepMonths,
                              athTriggerIndex,
                              drawdownReference,
                            });
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  for (const equityTargetPct of p4EqTargets) {
    for (const nasdaqEquityPct of p34Splits) {
      for (const rebalanceMode of getP4RebModes(equityTargetPct)) {
        for (const initialWaitMonths of p4InitialWaits) {
          for (const day1EquityPct of p4Day1Options) {
            for (const glidepathYears of [5, 10, 20]) {
              for (const glidepathStepMonths of [1, 12]) {
                for (const drawdownExitDropPct of p4Drops) {
                  for (const drawdownExitReentryMonths of p4Waits) {
                    for (const [drawdownExitSpreadMonths, drawdownExitSpreadStepMonths] of p4SpreadPairs) {
                      for (const athTriggerIndex of athIndices) {
                        for (const drawdownReference of peakRefs) {
                          addEntry({
                            deploymentStrategy: 'glidepath',
                            marketTimingStrategy: 'drawdown_exit',
                            equityTargetPct,
                            nasdaqEquityPct,
                            rebalanceMode,
                            initialWaitMonths,
                            day1EquityPct,
                            glidepathYears,
                            glidepathStepMonths,
                            drawdownExitDropPct,
                            drawdownExitReentryMonths,
                            drawdownExitSpreadMonths,
                            drawdownExitSpreadStepMonths,
                            athTriggerIndex,
                            drawdownReference,
                          });
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  return entries;
}

export function evaluateGridEntry(
  series: MonthlyPoint[],
  year: number,
  baseParams: SimulationParams,
  entry: GridSearchEntry,
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
): YearStrategyResult {
  const startIdx = findStartIndexForYear(series, year);
  const cohort = simulateCohort(
    series,
    startIdx,
    { ...baseParams, ...entry.patch },
    dailySeries,
    { nasdaqLookup },
  );
  return {
    id: entry.id,
    label: entry.label,
    deploymentStrategy: entry.deploymentStrategy,
    marketTimingStrategy: entry.marketTimingStrategy,
    startYm: cohort.startYm,
    endYm: cohort.endYm,
    yearsSimulated: cohort.yearsSimulated,
    isPartial: cohort.isPartial,
    survived: cohort.survived,
    depletionYear: cohort.depletionYear,
    endingTotalReal: cohort.endingTotalReal,
    endingTotalNominal: cohort.endingTotalNominal,
    minTotalReal: cohort.minTotalReal,
    tightMonths: cohort.tightMonths,
    maxRealPortfolioDrawdown: cohort.maxRealPortfolioDrawdown,
    longestUnderwaterMonths: cohort.longestUnderwaterMonths,
    paramsPatch: entry.patch,
  };
}

export function evaluateGridEntryAllYears(
  series: MonthlyPoint[],
  baseParams: SimulationParams,
  entry: GridSearchEntry,
  startIndices: number[],
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
): YearStrategyResult {
  const mergedParams = { ...baseParams, ...entry.patch };
  const cohorts = startIndices.map((idx) =>
    simulateCohort(series, idx, mergedParams, dailySeries, { nasdaqLookup }),
  );
  return aggregateAllYearsCohorts(
    {
      id: entry.id,
      label: entry.label,
      deploymentStrategy: entry.deploymentStrategy,
      marketTimingStrategy: entry.marketTimingStrategy,
    },
    cohorts,
    entry.patch,
  );
}

