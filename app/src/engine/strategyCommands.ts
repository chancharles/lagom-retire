import {
  DoubleEntryLedger,
  executeTradeOnLedger,
  generatePortfolioTradeCommand,
} from './accountLedger';
import type { LedgerClock, PortfolioTradeCommand } from './accountLedger';
import type {
  AccountType,
  DipBuyAthSellState,
  SimulationParams,
} from './types';

export const THRESHOLD_EPS = 1e-9;
export const DIP_BUY_THRESHOLDS = [-0.15, -0.3, -0.4] as const;
export const DIP_BUY_FRACTIONS = [0.2, 0.4, 1.0] as const;
export const ATH_SELL_THRESHOLDS = [0.15, 0.3, 0.4] as const;
export const ATH_SELL_FRACTIONS = [0.2, 0.3, 1.0] as const;

export function initAccountBalances(
  params: SimulationParams,
): Record<AccountType, number> {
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

export function initNonRegAcb(
  nonRegBalance: number,
  params: SimulationParams,
): number {
  if (isCashStartStrategy(params)) {
    return nonRegBalance;
  }
  const gainPct = Math.max(0, Math.min(1, params.nonRegUnrealizedGainPct));
  return nonRegBalance * (1 - gainPct);
}

export function getDrawdownExitThreshold(params: SimulationParams): number {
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

export function deployDrawdownExitTranche(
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

export function getStartingInvestableCad(params: SimulationParams): number {
  return (
    params.nonRegCad +
    params.nonRegUsd * params.fxUsdToCad +
    params.tfsaCad +
    params.rrspCad
  );
}

export function getEffectiveInitialWaitMonths(params: SimulationParams): number {
  if (
    params.marketTimingStrategy === 'dip_buy_ath_sell' ||
    params.deploymentStrategy === 'all_cash'
  ) {
    return 0;
  }
  return Math.max(0, Math.min(6, Math.round(params.initialWaitMonths)));
}

export function getTargetEquityWeight(
  params: SimulationParams,
  monthOffset: number,
): number {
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

export function rebalancePortfolio(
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

export function formatIndexNum(n: number): string {
  return n.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function createInitialDipBuyAthSellState(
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

export type InitialPortfolioCommand =
  | { kind: 'wait'; reason: string; detail: string }
  | { kind: 'trade'; command: PortfolioTradeCommand };

/**
 * Pure strategy decision for day-zero allocation or wait period.
 */
export function generateInitialPortfolioCommand(
  params: SimulationParams,
): InitialPortfolioCommand | null {
  if (
    params.marketTimingStrategy === 'dip_buy_ath_sell' ||
    params.deploymentStrategy === 'all_cash'
  ) {
    return null;
  }

  const waitMonths = getEffectiveInitialWaitMonths(params);
  if (waitMonths > 0) {
    return {
      kind: 'wait',
      reason: 'Initial Wait Period',
      detail: `Waiting ${waitMonths} ${waitMonths === 1 ? 'mo' : 'mos'} before first allocation`,
    };
  }

  const investable = getStartingInvestableCad(params);
  const currentEqWeight = Math.max(0, Math.min(1, params.currentEquityPct));
  const startEquities = investable * currentEqWeight;
  const currentPctLabel = Math.round(currentEqWeight * 100);
  const targetEqWeight = Math.max(0, Math.min(1, params.equityTargetPct));
  const targetPctLabel = Math.round(targetEqWeight * 100);

  if (params.deploymentStrategy === 'lump_sum') {
    const diff = investable * targetEqWeight - startEquities;
    const command = generatePortfolioTradeCommand({
      type: diff > 0 ? 'buy' : 'sell',
      amount: Math.abs(diff),
      reason: diff > 0 ? 'Initial Lump Sum' : 'Initial Trim to Target',
      detail: `Current ${currentPctLabel}% → Target ${targetPctLabel}% equities`,
    });
    return command ? { kind: 'trade', command } : null;
  }

  const day1EqWeight = Math.max(0, Math.min(1, params.day1EquityPct));
  const day1PctLabel = Math.round(day1EqWeight * 100);
  const diff = investable * day1EqWeight - startEquities;
  const command = generatePortfolioTradeCommand({
    type: diff > 0 ? 'buy' : 'sell',
    amount: Math.abs(diff),
    reason: diff > 0 ? 'Day 1 Equity Allocation' : 'Day 1 Trim to Allocation',
    detail: `Current ${currentPctLabel}% → Day 1 ${day1PctLabel}% (Target ${targetPctLabel}%)`,
  });
  return command ? { kind: 'trade', command } : null;
}

/**
 * Evaluate dip-buy / ATH-sell rules and execute generated trades on the ledger.
 */
export function applyDipBuyAthSellOnLedger(
  ledger: DoubleEntryLedger,
  clock: LedgerClock,
  close: number,
  ath: number,
  athDate: string,
  marketDrawdown: number,
  targetEqWeight: number,
  prevState: DipBuyAthSellState,
  indexLabel = 'S&P',
  refLabel = 'ATH',
  reasonSuffix = '',
): DipBuyAthSellState {
  const state: DipBuyAthSellState = { ...prevState };
  const clampedTargetEq = Math.max(0, Math.min(1, targetEqWeight));

  // 1. Sitting in cash waiting for initial -15% drop: track rising ATH
  if (state.buyTier === 0 && ledger.equities <= 0.01) {
    if (marketDrawdown > DIP_BUY_THRESHOLDS[0] + THRESHOLD_EPS) {
      state.cycleAth = ath;
      state.cycleAthDate = athDate;
      return state;
    }
  }

  // 2. Partial sell / new ATH followed by a new -15% crash -> start fresh buy cycle
  if (
    ath > state.cycleAth &&
    marketDrawdown <= DIP_BUY_THRESHOLDS[0] + THRESHOLD_EPS &&
    ledger.undeployedCash > 0.01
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
    ledger.undeployedCash > 0.01
  ) {
    const total = ledger.totalInvestable;
    state.buyCycleStartCash = Math.max(0, total * clampedTargetEq - ledger.equities);
  }
  while (
    state.buyTier < DIP_BUY_THRESHOLDS.length &&
    drawdownFromCycleAth <= DIP_BUY_THRESHOLDS[state.buyTier] + THRESHOLD_EPS &&
    ledger.undeployedCash > 0.01
  ) {
    const total = ledger.totalInvestable;
    const maxEqGap = Math.max(0, total * clampedTargetEq - ledger.equities);
    if (maxEqGap <= 0.01) {
      state.buyTier += 1;
      continue;
    }
    const isLast = state.buyTier === DIP_BUY_THRESHOLDS.length - 1;
    const desiredAmt = isLast
      ? maxEqGap
      : state.buyCycleStartCash * DIP_BUY_FRACTIONS[state.buyTier];
    const buyAmt = Math.min(ledger.undeployedCash, maxEqGap, desiredAmt);
    const pctLabel = Math.round(Math.abs(DIP_BUY_THRESHOLDS[state.buyTier]) * 100);
    const ddPct = (drawdownFromCycleAth * 100).toFixed(1);
    executeTradeOnLedger(
      ledger,
      {
        type: 'buy',
        amount: buyAmt,
        reason: `Dip Buy (-${pctLabel}% ${refLabel})${reasonSuffix}`,
        detail: `${indexLabel} ${formatIndexNum(close)} vs ${indexLabel} ${refLabel} ${formatIndexNum(state.cycleAth)} (${state.cycleAthDate}) — ${ddPct}%, crossed -${pctLabel}%`,
      },
      clock,
    );
    state.buyTier += 1;
  }

  // 4. Sell triggers (+15% -> 20%, +30% -> 30%, +40% -> all of equity balance when selling begins)
  if (
    ledger.equities > 0.01 &&
    state.cycleAth > 0 &&
    state.sellTier < ATH_SELL_THRESHOLDS.length
  ) {
    const gainAboveCycleAth = close / state.cycleAth - 1;
    if (state.sellTier === 0 && gainAboveCycleAth >= ATH_SELL_THRESHOLDS[0] - THRESHOLD_EPS) {
      state.sellCycleStartInvested = ledger.equities;
    }
    while (
      state.sellTier < ATH_SELL_THRESHOLDS.length &&
      gainAboveCycleAth >= ATH_SELL_THRESHOLDS[state.sellTier] - THRESHOLD_EPS &&
      ledger.equities > 0.01
    ) {
      const isLast = state.sellTier === ATH_SELL_THRESHOLDS.length - 1;
      const sellAmt = isLast
        ? ledger.equities
        : Math.min(
            ledger.equities,
            state.sellCycleStartInvested * ATH_SELL_FRACTIONS[state.sellTier],
          );
      const pctLabel = Math.round(ATH_SELL_THRESHOLDS[state.sellTier] * 100);
      const gainPct = (gainAboveCycleAth * 100).toFixed(1);
      executeTradeOnLedger(
        ledger,
        {
          type: 'sell',
          amount: sellAmt,
          reason: `${refLabel} Take-Profit (+${pctLabel}%)${reasonSuffix}`,
          detail: `${indexLabel} ${formatIndexNum(close)} vs Prior ${indexLabel} ${refLabel} ${formatIndexNum(state.cycleAth)} (${state.cycleAthDate}) — +${gainPct}%, crossed +${pctLabel}%`,
        },
        clock,
        { realizeNonRegGain: true },
      );
      state.sellTier += 1;
    }
    if (state.sellTier >= ATH_SELL_THRESHOLDS.length || ledger.equities <= 0.01) {
      if (ledger.equities > 0) {
        executeTradeOnLedger(
          ledger,
          { type: 'sell', amount: ledger.equities, reason: 'Dust sweep' },
          clock,
        );
      }
      state.buyTier = 0;
      state.buyCycleStartCash = 0;
      state.sellTier = 0;
      state.sellCycleStartInvested = 0;
      state.cycleAth = ath;
      state.cycleAthDate = athDate;
    }
  }

  return state;
}

export function applyScheduledDcaOnLedger(
  ledger: DoubleEntryLedger,
  clock: LedgerClock,
  params: SimulationParams,
  elapsedOffset: number,
  targetEqWeight: number,
): void {
  const stepInterval = Math.max(1, Math.min(12, Math.round(params.dcaStepMonths)));
  if (
    elapsedOffset < 1 ||
    elapsedOffset > params.dcaMonths ||
    (elapsedOffset % stepInterval !== 0 && elapsedOffset !== params.dcaMonths)
  ) {
    return;
  }
  const investable = ledger.totalInvestable;
  const gap = investable * targetEqWeight - ledger.equities;
  if (Math.abs(gap) <= 0.01) {
    return;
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
    executeTradeOnLedger(
      ledger,
      { type: 'buy', amount: Math.min(ledger.undeployedCash, step), reason: 'DCA Tranche', detail },
      clock,
    );
  } else {
    executeTradeOnLedger(
      ledger,
      { type: 'sell', amount: Math.min(ledger.equities, -step), reason: 'DCA Trim', detail },
      clock,
      { realizeNonRegGain: true },
    );
  }
}

export function applyMonthlyDeploymentOnLedger(
  ledger: DoubleEntryLedger,
  clock: LedgerClock,
  params: SimulationParams,
  monthOffset: number,
  localDrawdown: number,
  tranchesTriggered: number,
  reentryRemaining: number,
  hasReentered: boolean,
): number {
  if (
    reentryRemaining !== 0 ||
    params.marketTimingStrategy === 'dip_buy_ath_sell' ||
    params.deploymentStrategy === 'all_cash'
  ) {
    return tranchesTriggered;
  }

  const waitMonths = getEffectiveInitialWaitMonths(params);
  if (waitMonths > 0) {
    if (monthOffset < waitMonths) {
      return tranchesTriggered;
    }
    if (monthOffset === waitMonths) {
      if (!hasReentered) {
        const investable = ledger.totalInvestable;
        const targetEqWeight = Math.max(0, Math.min(1, params.equityTargetPct));
        const targetPctLabel = Math.round(targetEqWeight * 100);
        if (params.deploymentStrategy === 'lump_sum') {
          const diff = investable * targetEqWeight - ledger.equities;
          if (Math.abs(diff) > 0.01) {
            if (diff > 0) {
              executeTradeOnLedger(
                ledger,
                {
                  type: 'buy',
                  amount: Math.min(ledger.undeployedCash, diff),
                  reason: 'Initial Lump Sum',
                  detail: `After ${waitMonths}m wait → Target ${targetPctLabel}% equities`,
                },
                clock,
              );
            } else {
              executeTradeOnLedger(
                ledger,
                {
                  type: 'sell',
                  amount: Math.min(ledger.equities, -diff),
                  reason: 'Initial Trim to Target',
                  detail: `After ${waitMonths}m wait → Target ${targetPctLabel}% equities`,
                },
                clock,
                { realizeNonRegGain: true },
              );
            }
          }
        } else {
          const day1EqWeight = Math.max(0, Math.min(1, params.day1EquityPct));
          const day1PctLabel = Math.round(day1EqWeight * 100);
          const diff = investable * day1EqWeight - ledger.equities;
          if (Math.abs(diff) > 0.01) {
            if (diff > 0) {
              executeTradeOnLedger(
                ledger,
                {
                  type: 'buy',
                  amount: Math.min(ledger.undeployedCash, diff),
                  reason: 'Initial Equity Allocation',
                  detail: `After ${waitMonths}m wait → ${day1PctLabel}% initial (Target ${targetPctLabel}%)`,
                },
                clock,
              );
            } else {
              executeTradeOnLedger(
                ledger,
                {
                  type: 'sell',
                  amount: Math.min(ledger.equities, -diff),
                  reason: 'Initial Trim to Allocation',
                  detail: `After ${waitMonths}m wait → ${day1PctLabel}% initial (Target ${targetPctLabel}%)`,
                },
                clock,
                { realizeNonRegGain: true },
              );
            }
          }
        }
      }
      return tranchesTriggered;
    }
  }

  if (
    params.deploymentStrategy === 'lump_sum' ||
    params.deploymentStrategy === 'glidepath'
  ) {
    return tranchesTriggered;
  }

  const elapsedOffset = monthOffset - waitMonths;
  const targetEqWeight = Math.max(0, Math.min(1, params.equityTargetPct));

  if (params.deploymentStrategy === 'dca') {
    applyScheduledDcaOnLedger(ledger, clock, params, elapsedOffset, targetEqWeight);
  } else if (params.deploymentStrategy === 'drawdown_tranches') {
    const thresholds = [-0.1, -0.2, -0.3];
    while (
      tranchesTriggered < thresholds.length &&
      localDrawdown <= thresholds[tranchesTriggered] &&
      ledger.undeployedCash > 0.01
    ) {
      const investable = ledger.totalInvestable;
      const gap = investable * targetEqWeight - ledger.equities;
      if (gap <= 0.01) break;
      const remainingTranches = thresholds.length - tranchesTriggered;
      const accelAmt = Math.min(ledger.undeployedCash, gap / remainingTranches);
      if (accelAmt > 0.01) {
        const pctLabel = Math.round(Math.abs(thresholds[tranchesTriggered]) * 100);
        const ddPct = (localDrawdown * 100).toFixed(1);
        executeTradeOnLedger(
          ledger,
          {
            type: 'buy',
            amount: accelAmt,
            reason: `Dip Accel (-${pctLabel}%)`,
            detail: `Local DD ${ddPct}% crossed -${pctLabel}% trigger`,
          },
          clock,
        );
      }
      tranchesTriggered += 1;
    }
    applyScheduledDcaOnLedger(ledger, clock, params, elapsedOffset, targetEqWeight);
  }

  return tranchesTriggered;
}

/**
 * Pure generator for glidepath, annual, or threshold rebalancing trades.
 */
export function generateRebalanceTradeCommand(input: {
  params: SimulationParams;
  monthOffset: number;
  equities: number;
  undeployedCash: number;
  canRebalance: boolean;
  expenseOnly?: boolean;
}): PortfolioTradeCommand | null {
  const { params, monthOffset, equities, undeployedCash, canRebalance, expenseOnly } = input;
  const investableActive = equities + undeployedCash;
  if (expenseOnly || !canRebalance || investableActive <= 1) return null;

  const targetEqWeight = getTargetEquityWeight(params, monthOffset);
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

  if (!doRebalance) return null;

  const rebalanced = rebalancePortfolio(equities, undeployedCash, targetEqWeight);
  const rebDiff = rebalanced.equities - equities;
  if (Math.abs(rebDiff) <= 0.01) return null;

  return {
    type: rebDiff > 0 ? 'buy' : 'sell',
    amount: Math.abs(rebDiff),
    reason: doGlidepathStep
      ? 'Glidepath Step'
      : params.rebalanceMode === 'annual'
        ? 'Annual Rebalance'
        : 'Threshold Rebalance',
    detail: `Rebalance to ${Math.round(targetEqWeight * 100)}% equities`,
  };
}
