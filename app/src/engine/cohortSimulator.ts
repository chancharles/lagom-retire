import {
  applyAnnualTaxOnLedger,
  applyCashReserveRefillOnLedger,
  applyCommandsInOrder,
  applyExpenseOnLedger,
  applyMarketReturnToLedger,
  applyScheduledIncomeOnLedger,
  createDoubleEntryLedger,
  createIncomeAccumulator,
  DoubleEntryLedger,
  executeTradeOnLedger,
  flushIncomeOnLedger,
  generateAnnualTaxCommand,
  generateAutoCashReserveRefillCommand,
  generateScheduledCommandsForStep,
  projectTransactions,
  recordWaitOnLedger,
} from './accountLedger';
import type {
  ExpenseCommand,
  IncomeAccumulator,
  LedgerClock,
} from './accountLedger';
import { calculateEstateTax } from './canadianTax';
import { INITIAL_SIMULATION_PARAMS } from './config';
import { findDailyMonthEndIndex } from './sp500';
import {
  applyDipBuyAthSellOnLedger,
  applyMonthlyDeploymentOnLedger,
  createInitialDipBuyAthSellState,
  deployDrawdownExitTranche,
  formatIndexNum,
  generateInitialPortfolioCommand,
  generateRebalanceTradeCommand,
  getDrawdownExitThreshold,
  getDrawdownExitTotalTranches,
  getEffectiveInitialWaitMonths,
  getStartingInvestableCad,
  getTargetEquityWeight,
  initAccountBalances,
  initNonRegAcb,
} from './strategyCommands';
import type {
  CohortResult,
  DailyPoint,
  DipBuyAthSellState,
  FundingSource,
  GauntletSummary,
  MonthlyPoint,
  MonthlySnapshot,
  NasdaqLookup,
  ScheduledExpenseCommand,
  SimulationParams,
} from './types';

export interface SimulateCohortOptions {
  recordTransactions?: boolean;
  recordJournal?: boolean;
  nasdaqLookup?: NasdaqLookup;
  scheduledExpenses?: ScheduledExpenseCommand[];
}

export const DEFAULT_PARAMS: SimulationParams = INITIAL_SIMULATION_PARAMS;

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const weight = idx - lo;
  return sorted[lo] * (1 - weight) + sorted[hi] * weight;
}

function applyInitialCommandToLedger(
  ledger: DoubleEntryLedger,
  params: SimulationParams,
  clock: LedgerClock,
): void {
  const initialCmd = generateInitialPortfolioCommand(params);
  if (!initialCmd) return;
  if (initialCmd.kind === 'wait') {
    recordWaitOnLedger(
      ledger,
      { reason: initialCmd.reason, detail: initialCmd.detail },
      clock,
    );
    return;
  }
  executeTradeOnLedger(ledger, initialCmd.command, clock, {
    realizeNonRegGain: initialCmd.command.type === 'sell',
  });
}

function applyMonthlyCashflowsAndRebalance(input: {
  ledger: DoubleEntryLedger;
  clock: LedgerClock;
  income?: IncomeAccumulator;
  params: SimulationParams;
  monthOffset: number;
  ym: string;
  close: number;
  localDrawdown: number;
  realPeak: number;
  spendingScale: number;
  canRebalance: boolean;
  scheduledExpenses?: ScheduledExpenseCommand[];
  expenseOnly?: boolean;
  expenseCommand?: ScheduledExpenseCommand;
}): {
  realPeak: number;
  spendingScale: number;
  snapshot: MonthlySnapshot;
  depleted: boolean;
} {
  const {
    ledger,
    clock,
    params,
    monthOffset,
    ym,
    close,
    localDrawdown,
    canRebalance,
    income,
  } = input;
  let { realPeak, spendingScale } = input;

  // Reset annual YTD taxable income & investment income at the start of each 12-month retirement year
  if (!input.expenseOnly && monthOffset % 12 === 1) {
    ledger.resetAnnualYtd(true);
  }

  // 3. Inflation factor & monthly spending need
  const cpiFactor = clock.cpiFactor;
  const yearNumber = Math.ceil(monthOffset / 12);

  // Guardrails adjustment at the start of each retirement year (after Year 1)
  if (
    !input.expenseOnly &&
    (params.withdrawalStrategy === 'guardrails' ||
      params.withdrawalStrategy === 'cash_bucket_guardrails') &&
    monthOffset > 12 &&
    monthOffset % 12 === 1
  ) {
    const currentRealTotal = ledger.totalWealth / cpiFactor;
    const startingRealTotal = getStartingInvestableCad(params) + params.cashReserveCad;
    if (currentRealTotal < startingRealTotal * 0.8) {
      spendingScale = Math.max(1 - params.guardrailCutPct, 0.7);
    } else if (currentRealTotal > startingRealTotal * 1.15) {
      spendingScale = 1.05;
    } else {
      spendingScale = 1.0;
    }
  }

  const grossSpendNominal = input.expenseOnly
    ? 0
    : (params.annualSpendingCad / 12) * cpiFactor * spendingScale;
  const cppOasOffsetNominal =
    !input.expenseOnly && yearNumber >= params.cppOasStartYear
      ? (params.cppOasAnnualCad / 12) * cpiFactor
      : 0;
  const otherIncomeOffsetNominal =
    !input.expenseOnly && yearNumber >= params.otherIncomeStartYear
      ? (params.otherIncomeAnnualCad / 12) * cpiFactor
      : 0;
  const totalPensionOffsetNominal = cppOasOffsetNominal + otherIncomeOffsetNominal;
  // CPP/OAS and Other Income (DB/pension) are 100% taxable ordinary income filling bottom brackets
  ledger.addTaxableIncomeReal(totalPensionOffsetNominal / cpiFactor);
  const netNeededNominal = input.expenseOnly
    ? 0
    : Math.max(0, grossSpendNominal - totalPensionOffsetNominal);

  // Generate the period's recurring and scheduled commands before applying them through the ledger.
  const recurringCommand: ExpenseCommand = {
    description: 'Expense Withdrawal',
    amountNominal: netNeededNominal,
    source: 'strategy',
  };
  const recurringResult = applyExpenseOnLedger({
    ledger,
    command: recurringCommand,
    params,
    clock,
    localDrawdown,
  });
  let fundingSource: FundingSource =
    netNeededNominal === 0 ? 'cpp_oas' : recurringResult.fundingSource;
  let withdrawnNominal = netNeededNominal === 0 ? 0 : recurringResult.fundedNominal;
  let depleted = recurringResult.depleted;

  const scheduledExpensesToRun: ScheduledExpenseCommand[] = [];
  for (const command of input.scheduledExpenses ?? []) {
    if (command.kind === 'taxable_income' || command.kind === 'non_taxable_income') {
      applyScheduledIncomeOnLedger({
        ledger,
        command,
        params,
        clock,
      });
    } else {
      scheduledExpensesToRun.push(command);
    }
  }

  const scheduledCommands: ExpenseCommand[] = [
    ...scheduledExpensesToRun.map((command) => ({
      id: command.id,
      date: command.date,
      appliedDate: command.appliedDate,
      description: command.description,
      amountNominal:
        command.amountReal !== undefined
          ? command.amountReal * cpiFactor
          : (command.amountNominal ?? 0),
      source: 'scheduled' as const,
    })),
    ...(input.expenseCommand
      ? [{
          id: input.expenseCommand.id,
          date: input.expenseCommand.date,
          appliedDate: input.expenseCommand.appliedDate,
          description: input.expenseCommand.description,
          amountNominal:
            input.expenseCommand.amountReal !== undefined
              ? input.expenseCommand.amountReal * cpiFactor
              : (input.expenseCommand.amountNominal ?? 0),
          source: 'scheduled' as const,
        }]
      : []),
  ];
  const scheduledResults = applyCommandsInOrder(scheduledCommands, (command) =>
    applyExpenseOnLedger({
      ledger,
      command,
      params,
      clock,
      localDrawdown,
    }),
  );
  const scheduledWithdrawalNominal = scheduledResults.reduce(
    (sum, result) => sum + result.fundedNominal,
    0,
  );
  depleted ||= scheduledResults.some((result) => result.depleted);
  if (input.expenseOnly && scheduledResults.length > 0) {
    fundingSource = scheduledResults[scheduledResults.length - 1].fundingSource;
  }
  withdrawnNominal += scheduledWithdrawalNominal;

  // 5. Optional Cash Reserve Refill when market is healthy (Dynamic Bucket mode)
  const refillCommand = generateAutoCashReserveRefillCommand({
    state: {
      equities: ledger.equities,
      undeployedCash: ledger.undeployedCash,
      cashReserve: ledger.cashReserve,
    },
    params,
    cpiFactor,
    localDrawdown,
    expenseOnly: input.expenseOnly,
  });
  if (refillCommand) {
    applyCashReserveRefillOnLedger(ledger, refillCommand, clock);
  }

  // 6. Rebalancing (between Equities and Portfolio Cash)
  const rebalanceCommand = generateRebalanceTradeCommand({
    params,
    monthOffset,
    equities: ledger.equities,
    undeployedCash: ledger.undeployedCash,
    canRebalance,
    expenseOnly: input.expenseOnly,
  });
  if (rebalanceCommand) {
    executeTradeOnLedger(ledger, rebalanceCommand, clock, {
      realizeNonRegGain: rebalanceCommand.type === 'sell',
    });
  }

  // 7. Annual Non-Reg Tax Settlement (interest, dividends, and realized capital gains)
  if (!input.expenseOnly && monthOffset % 12 === 0) {
    flushIncomeOnLedger(ledger, income, clock, false);
    const taxCommand = generateAnnualTaxCommand({
      ytdNonRegInterestNominal: ledger.ytdNonRegInterestNominal,
      ytdNonRegDividendsNominal: ledger.ytdNonRegDividendsNominal,
      ytdNonRegRealizedCapGainsNominal: ledger.ytdNonRegRealizedCapGainsNominal,
      ytdTaxableIncomeReal: ledger.ytdTaxableIncomeReal,
      cpiFactor,
      province: params.province,
      filingStatus: params.filingStatus,
    });
    if (taxCommand) {
      applyAnnualTaxOnLedger(ledger, taxCommand, clock);
    }
  }

  const totalNominal = ledger.totalWealth;
  const totalReal = totalNominal / cpiFactor;
  if (totalReal > realPeak) {
    realPeak = totalReal;
  }
  const portfolioRealDrawdown = realPeak > 0 ? totalReal / realPeak - 1 : 0;

  if (totalNominal <= 1 && !depleted) {
    depleted = true;
    fundingSource = 'depleted';
  }

  const balances = ledger.accountBalances;
  const annualExpenseNominal = grossSpendNominal * 12;
  const snapshot: MonthlySnapshot = {
    monthIndex: monthOffset,
    yearNumber,
    ym,
    equitiesNominal: ledger.equities,
    cashReserveNominal: ledger.cashReserve,
    undeployedCashNominal: ledger.undeployedCash,
    totalNominal,
    nonRegNominal: balances.non_reg,
    tfsaNominal: balances.tfsa,
    rrspNominal: balances.rrsp,
    annualExpenseNominal,
    equitiesReal: ledger.equities / cpiFactor,
    cashReserveReal: ledger.cashReserve / cpiFactor,
    undeployedCashReal: ledger.undeployedCash / cpiFactor,
    totalReal,
    nonRegReal: balances.non_reg / cpiFactor,
    tfsaReal: balances.tfsa / cpiFactor,
    rrspReal: balances.rrsp / cpiFactor,
    annualExpenseReal: annualExpenseNominal / cpiFactor,
    withdrawalNominal: withdrawnNominal,
    withdrawalReal: withdrawnNominal / cpiFactor,
    fundingSource,
    sp500Close: close,
    sp500Drawdown: localDrawdown,
    portfolioRealDrawdown,
  };

  return {
    realPeak,
    spendingScale,
    snapshot,
    depleted,
  };
}

interface StepMonthContext {
  ledger: DoubleEntryLedger;
  monthOffset: number;
  point: MonthlyPoint;
  localPeakSp500: number;
  triggerLocalPeak: number;
  triggerLocalPeakDate: string;
  realPeak: number;
  spendingScale: number;
  tranchesTriggered: number;
  reentryMonthsRemaining: number;
  reentrySpreadRemaining: number;
  reentrySpreadWaitMonths: number;
  drawdownExitArmed: boolean;
  hasReentered: boolean;
  dipAccelDeploymentComplete: boolean;
  dipBuyAthSellState: DipBuyAthSellState;
  params: SimulationParams;
  nasdaqLookup?: NasdaqLookup;
  scheduledExpenses?: ScheduledExpenseCommand[];
  income?: IncomeAccumulator;
}

interface StepMonthOutput {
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
  dipAccelDeploymentComplete: boolean;
  dipBuyAthSellState: DipBuyAthSellState;
  snapshot: MonthlySnapshot;
  depleted: boolean;
}

function stepSingleMonth(ctx: StepMonthContext): StepMonthOutput {
  const { ledger, params, point, monthOffset, nasdaqLookup } = ctx;
  let {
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
    dipAccelDeploymentComplete,
    dipBuyAthSellState,
  } = ctx;

  const cpiFactor = Math.pow(1 + params.inflationRate, monthOffset / 12);
  const clock: LedgerClock = {
    date: point.ym,
    ym: point.ym,
    close: point.close,
    cpiFactor,
  };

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
  const spDivRate = monthlyDivFactor - 1;
  const ndxDivRate = monthlyNdxDivFactor - 1;
  const blendedDivRate =
    ndxWeight > 0 && ndxPoint
      ? (1 - ndxWeight) * spDivRate + ndxWeight * ndxDivRate
      : spDivRate;

  if (monthOffset % 12 === 1) {
    ledger.resetAnnualYtd(false);
  }
  applyMarketReturnToLedger(
    ledger,
    {
      equityReturn: monthlyEquityReturn,
      cashReturn: monthlyCashReturn,
      blendedDivRate,
    },
    clock,
    ctx.income,
  );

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

  if (params.marketTimingStrategy === 'drawdown_exit' && dipAccelDeploymentComplete) {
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
          ledger.equities,
          ledger.undeployedCash,
          targetEqWeight,
          totalTranches,
        );
        executeTradeOnLedger(
          ledger,
          {
            type: 'buy',
            amount: deployed.deployedAmt,
            reason: totalTranches > 1 ? 'Re-Entry Tranche' : 'Re-Entry Buy',
            detail:
              totalTranches > 1
                ? `After ${params.drawdownExitReentryMonths}m wait (1/${totalTranches} spread${spreadStep > 1 ? `, every ${spreadStep}m` : ''})`
                : `After ${params.drawdownExitReentryMonths}m wait window`,
          },
          clock,
        );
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
          ledger.equities,
          ledger.undeployedCash,
          targetEqWeight,
          reentrySpreadRemaining,
        );
        const trancheNum = totalTranches - deployed.nextRemaining;
        executeTradeOnLedger(
          ledger,
          {
            type: 'buy',
            amount: deployed.deployedAmt,
            reason: 'Re-Entry Tranche',
            detail: `Re-entry spread ${trancheNum}/${totalTranches}${spreadStep > 1 ? ` (every ${spreadStep}m)` : ''}`,
          },
          clock,
        );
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
        const exitAmt = ledger.equities;
        const dropPct = Math.round(Math.abs(params.drawdownExitDropPct) * 100);
        const ddPct = (triggerDrawdown * 100).toFixed(1);
        const triggerDetail = `${idxName} ${formatIndexNum(triggerClose)} vs ${idxName} ${refName} ${formatIndexNum(triggerAth)} (${triggerAthDate}) — ${ddPct}%, crossed -${dropPct}%`;
        if (exitAmt > 0.01) {
          executeTradeOnLedger(
            ledger,
            {
              type: 'sell',
              amount: exitAmt,
              reason: `${exitPrefix} (-${dropPct}%)${triggerSuffix}`,
              detail: triggerDetail,
            },
            clock,
            { realizeNonRegGain: true },
          );
        } else {
          recordWaitOnLedger(
            ledger,
            {
              reason: `Wait Window Started (-${dropPct}%)${triggerSuffix}`,
              detail: `${triggerDetail}; waiting ${params.drawdownExitReentryMonths}m to buy`,
            },
            clock,
          );
        }
        reentryMonthsRemaining = Math.max(1, Math.round(params.drawdownExitReentryMonths));
        reentrySpreadRemaining = 0;
        reentrySpreadWaitMonths = 0;
        drawdownExitArmed = false;
      }
    }
  } else if (params.marketTimingStrategy === 'dip_buy_ath_sell') {
    const targetEqWeight = getTargetEquityWeight(params, monthOffset);
    dipBuyAthSellState = applyDipBuyAthSellOnLedger(
      ledger,
      clock,
      triggerClose,
      triggerAth,
      triggerAthDate,
      triggerDrawdown,
      targetEqWeight,
      dipBuyAthSellState,
      idxName,
      refName,
      triggerSuffix,
    );
  }

  // 2. Capital Deployment (for DCA and Drawdown Tranches)
  tranchesTriggered = applyMonthlyDeploymentOnLedger(
    ledger,
    clock,
    params,
    monthOffset,
    localDrawdown,
    tranchesTriggered,
    reentryMonthsRemaining + reentrySpreadRemaining,
    hasReentered,
  );

  if (!dipAccelDeploymentComplete && params.deploymentStrategy === 'drawdown_tranches') {
    const waitM = getEffectiveInitialWaitMonths(params);
    const targetEq = Math.max(0, Math.min(1, params.equityTargetPct));
    const eqGap = Math.abs(ledger.totalInvestable * targetEq - ledger.equities);
    if (
      monthOffset >= waitM + params.dcaMonths ||
      tranchesTriggered >= 3 ||
      (monthOffset >= waitM && eqGap <= 0.01)
    ) {
      dipAccelDeploymentComplete = true;
      if (params.marketTimingStrategy === 'drawdown_exit') {
        const exitThreshold = getDrawdownExitThreshold(params);
        if (useLocalPeak) {
          triggerLocalPeak = triggerClose;
          triggerLocalPeakDate = point.ym;
          drawdownExitArmed = true;
        } else {
          drawdownExitArmed = triggerDrawdown > exitThreshold;
        }
      }
    }
  }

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
    ledger,
    clock,
    params,
    monthOffset,
    ym: point.ym,
    close: point.close,
    localDrawdown,
    realPeak,
    spendingScale,
    canRebalance,
    scheduledExpenses: ctx.scheduledExpenses,
    income: ctx.income,
  });

  return {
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
    dipAccelDeploymentComplete,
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

  const startingInvestableCad = getStartingInvestableCad(params);
  const currentEqWeight = Math.max(0, Math.min(1, params.currentEquityPct));
  const startEquities = startingInvestableCad * currentEqWeight;
  const startCash = startingInvestableCad - startEquities;
  const initialAccounts = initAccountBalances(params);
  const initialAcb = initNonRegAcb(initialAccounts.non_reg, params);

  const recordTx = Boolean(options?.recordTransactions);
  const recordJournal = Boolean(options?.recordJournal);
  const ledger = createDoubleEntryLedger({
    equities: startEquities,
    undeployedCash: startCash,
    cashReserve: params.cashReserveCad,
    accountBalances: initialAccounts,
    nonRegAcb: initialAcb,
    date: startDay.date,
    ym: startPoint.ym,
    close: startDay.close,
    recordJournal: recordTx || recordJournal,
  });

  applyInitialCommandToLedger(ledger, params, {
    date: startDay.date,
    ym: startPoint.ym,
    close: startDay.close,
    cpiFactor: 1,
  });

  const income = createIncomeAccumulator();
  const startingTotalCad = startingInvestableCad + params.cashReserveCad;
  let realPeak = startingTotalCad;
  let localPeakSp500 = startDay.close;
  let spendingScale = 1.0;
  let tranchesTriggered = 0;
  let reentryDaysRemaining = 0;
  let reentrySpreadMonthsRemaining = 0;
  let reentrySpreadDaysUntilNext = 0;
  let hasReentered = false;
  const initialWaitForDipDaily = getEffectiveInitialWaitMonths(params);
  let dipAccelDeploymentComplete =
    params.deploymentStrategy !== 'drawdown_tranches' ||
    (initialWaitForDipDaily === 0 &&
      Math.abs(params.day1EquityPct - params.equityTargetPct) <= 1e-9);
  const nasdaqLookup = options?.nasdaqLookup;
  const startNdxDay =
    nasdaqLookup?.dailyByDate.get(startDay.date) ??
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

  const startBalances = ledger.accountBalances;
  const snapshots: MonthlySnapshot[] = [
    {
      monthIndex: 0,
      yearNumber: 0,
      ym: startPoint.ym,
      equitiesNominal: ledger.equities,
      cashReserveNominal: ledger.cashReserve,
      undeployedCashNominal: ledger.undeployedCash,
      totalNominal: startingTotalCad,
      nonRegNominal: startBalances.non_reg,
      tfsaNominal: startBalances.tfsa,
      rrspNominal: startBalances.rrsp,
      annualExpenseNominal: params.annualSpendingCad,
      equitiesReal: ledger.equities,
      cashReserveReal: ledger.cashReserve,
      undeployedCashReal: ledger.undeployedCash,
      totalReal: startingTotalCad,
      nonRegReal: startBalances.non_reg,
      tfsaReal: startBalances.tfsa,
      rrspReal: startBalances.rrsp,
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
  let scheduledWithdrawalNominalThisMonth = 0;
  let scheduledWithdrawalRealThisMonth = 0;
  let scheduledDepletedThisMonth = false;

  for (
    let d = dailyStartIdx + 1;
    d < dailySeries.length && monthOffset < targetMonths;
    d += 1
  ) {
    const day = dailySeries[d];
    dayInMonth += 1;
    const daysInMonth = Math.max(1, day.daysInMonth);

    const cpiFactorDaily = Math.pow(
      1 + params.inflationRate,
      (monthOffset + dayInMonth / daysInMonth) / 12,
    );
    lastDay = day;
    lastCpiDaily = cpiFactorDaily;
    const dayClock: LedgerClock = {
      date: day.date,
      ym: day.ym,
      close: day.close,
      cpiFactor: cpiFactorDaily,
    };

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

    const spDailyDivRate = dailyDivFactor - 1;
    const ndxDailyDivRate = dailyNdxDivFactor - 1;
    const blendedDailyDivRate =
      ndxWeight > 0 && ndxDay
        ? (1 - ndxWeight) * spDailyDivRate + ndxWeight * ndxDailyDivRate
        : spDailyDivRate;

    applyMarketReturnToLedger(
      ledger,
      {
        equityReturn: dailyEquityReturn,
        cashReturn: dailyCashReturn,
        blendedDivRate: blendedDailyDivRate,
      },
      dayClock,
      income,
    );

    if (day.close > localPeakSp500) {
      localPeakSp500 = day.close;
    }
    const localDrawdown = localPeakSp500 > 0 ? day.close / localPeakSp500 - 1 : 0;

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
    if (params.marketTimingStrategy === 'drawdown_exit' && dipAccelDeploymentComplete) {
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
            ledger.equities,
            ledger.undeployedCash,
            targetEqWeight,
            totalTranches,
          );
          executeTradeOnLedger(
            ledger,
            {
              type: 'buy',
              amount: deployed.deployedAmt,
              reason: totalTranches > 1 ? 'Re-Entry Tranche' : 'Re-Entry Buy',
              detail:
                totalTranches > 1
                  ? `After ${params.drawdownExitReentryMonths}m wait (1/${totalTranches} spread${spreadStep > 1 ? `, every ${spreadStep}m` : ''})`
                  : `After ${params.drawdownExitReentryMonths}m wait window`,
            },
            dayClock,
          );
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
            ledger.equities,
            ledger.undeployedCash,
            targetEqWeight,
            reentrySpreadMonthsRemaining,
          );
          const trancheNum = totalTranches - deployed.nextRemaining;
          executeTradeOnLedger(
            ledger,
            {
              type: 'buy',
              amount: deployed.deployedAmt,
              reason: 'Re-Entry Tranche',
              detail: `Re-entry spread ${trancheNum}/${totalTranches}${spreadStep > 1 ? ` (every ${spreadStep}m)` : ''}`,
            },
            dayClock,
          );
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
          const exitAmt = ledger.equities;
          const dropPct = Math.round(Math.abs(params.drawdownExitDropPct) * 100);
          const ddPct = (triggerDrawdown * 100).toFixed(1);
          const triggerDetail = `${idxName} ${formatIndexNum(triggerClose)} vs ${idxName} ${refName} ${formatIndexNum(triggerAth)} (${triggerAthDate}) — ${ddPct}%, crossed -${dropPct}%`;
          if (exitAmt > 0.01) {
            executeTradeOnLedger(
              ledger,
              {
                type: 'sell',
                amount: exitAmt,
                reason: `${exitPrefix} (-${dropPct}%)${triggerSuffix}`,
                detail: triggerDetail,
              },
              dayClock,
              { realizeNonRegGain: true },
            );
          } else {
            recordWaitOnLedger(
              ledger,
              {
                reason: `Wait Window Started (-${dropPct}%)${triggerSuffix}`,
                detail: `${triggerDetail}; waiting ${params.drawdownExitReentryMonths}m to buy`,
              },
              dayClock,
            );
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
      const targetEqWeight = getTargetEquityWeight(params, approxMonthOffset);
      dipBuyAthSellState = applyDipBuyAthSellOnLedger(
        ledger,
        dayClock,
        triggerClose,
        triggerAth,
        triggerAthDate,
        triggerDrawdown,
        targetEqWeight,
        dipBuyAthSellState,
        idxName,
        refName,
        triggerSuffix,
      );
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
      ledger.totalInvestable > 1
    ) {
      const targetEqWeight = getTargetEquityWeight(params, approxMonthOffset);
      if (Math.abs(ledger.equities / ledger.totalInvestable - targetEqWeight) > 0.05) {
        const rebDiff = ledger.totalInvestable * targetEqWeight - ledger.equities;
        if (Math.abs(rebDiff) > 0.01) {
          executeTradeOnLedger(
            ledger,
            {
              type: rebDiff > 0 ? 'buy' : 'sell',
              amount: Math.abs(rebDiff),
              reason: 'Threshold Rebalance',
              detail: `Rebalance to ${Math.round(targetEqWeight * 100)}% equities`,
            },
            dayClock,
            { realizeNonRegGain: rebDiff < 0 },
          );
        }
      }
    }

    const scheduledCommandsForDay = generateScheduledCommandsForStep(
      options?.scheduledExpenses ?? [],
      day.date,
      'daily',
      startDay.date,
      dailySeries[d - 1]?.date ?? startDay.date,
    );
    for (const command of day.isMonthEnd ? [] : scheduledCommandsForDay) {
      const expenseOut = applyMonthlyCashflowsAndRebalance({
        ledger,
        clock: dayClock,
        params,
        monthOffset,
        ym: day.ym,
        close: day.close,
        localDrawdown,
        realPeak,
        spendingScale,
        canRebalance: false,
        expenseOnly: true,
        expenseCommand: command,
      });
      realPeak = expenseOut.realPeak;
      scheduledWithdrawalNominalThisMonth += expenseOut.snapshot.withdrawalNominal;
      scheduledWithdrawalRealThisMonth += expenseOut.snapshot.withdrawalReal;
      scheduledDepletedThisMonth ||= expenseOut.depleted;
      if (expenseOut.depleted && survived) {
        survived = false;
        depletionYear = Math.ceil((monthOffset + dayInMonth / daysInMonth) / 12);
      }
    }

    const totalNominalDaily = ledger.totalWealth;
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

      tranchesTriggered = applyMonthlyDeploymentOnLedger(
        ledger,
        dayClock,
        params,
        monthOffset,
        localDrawdown,
        tranchesTriggered,
        reentryDaysRemaining + reentrySpreadMonthsRemaining,
        hasReentered,
      );

      if (!dipAccelDeploymentComplete && params.deploymentStrategy === 'drawdown_tranches') {
        const targetEq = Math.max(0, Math.min(1, params.equityTargetPct));
        const eqGap = Math.abs(ledger.totalInvestable * targetEq - ledger.equities);
        if (
          monthOffset >= waitMonthsDaily + params.dcaMonths ||
          tranchesTriggered >= 3 ||
          (monthOffset >= waitMonthsDaily && eqGap <= 0.01)
        ) {
          dipAccelDeploymentComplete = true;
          if (params.marketTimingStrategy === 'drawdown_exit') {
            const exitThreshold = getDrawdownExitThreshold(params);
            if (useLocalPeak) {
              triggerLocalPeak = triggerClose;
              triggerLocalPeakDate = day.date;
              drawdownExitArmed = true;
            } else {
              drawdownExitArmed = triggerDrawdown > exitThreshold;
            }
          }
        }
      }

      const canRebalanceMonthEnd =
        reentryDaysRemaining + reentrySpreadMonthsRemaining === 0 &&
        monthOffset >= waitMonthsDaily &&
        params.marketTimingStrategy !== 'dip_buy_ath_sell' &&
        (params.deploymentStrategy !== 'all_cash' || hasReentered) &&
        ((params.deploymentStrategy !== 'dca' &&
          params.deploymentStrategy !== 'drawdown_tranches') ||
          monthOffset > waitMonthsDaily + params.dcaMonths);

      const cashflowOut = applyMonthlyCashflowsAndRebalance({
        ledger,
        clock: dayClock,
        params,
        monthOffset,
        ym: day.ym,
        close: day.close,
        localDrawdown,
        realPeak,
        spendingScale,
        canRebalance: canRebalanceMonthEnd,
        scheduledExpenses: scheduledCommandsForDay,
        income,
      });

      realPeak = cashflowOut.realPeak;
      spendingScale = cashflowOut.spendingScale;
      if (monthOffset % 12 === 0) {
        ledger.resetAnnualYtd(false);
      }

      const snap: MonthlySnapshot = {
        ...cashflowOut.snapshot,
        withdrawalNominal:
          cashflowOut.snapshot.withdrawalNominal + scheduledWithdrawalNominalThisMonth,
        withdrawalReal:
          cashflowOut.snapshot.withdrawalReal + scheduledWithdrawalRealThisMonth,
        ...(scheduledDepletedThisMonth ? { fundingSource: 'depleted' as const } : {}),
      };
      scheduledWithdrawalNominalThisMonth = 0;
      scheduledWithdrawalRealThisMonth = 0;
      const stepDepleted = cashflowOut.depleted || scheduledDepletedThisMonth;
      scheduledDepletedThisMonth = false;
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

      if (stepDepleted && survived) {
        survived = false;
        depletionYear = snap.yearNumber;
      }
    }
  }

  if (recordTx || recordJournal) {
    flushIncomeOnLedger(
      ledger,
      income,
      {
        date: lastDay.date,
        ym: lastDay.ym,
        close: lastDay.close,
        cpiFactor: lastCpiDaily,
      },
      true,
    );
  }

  const lastSnap = snapshots[snapshots.length - 1];
  const isPartial = monthOffset < targetMonths;
  const w5 = extractMilestoneWealth(snapshots, depletionYear, 5);
  const w10 = extractMilestoneWealth(snapshots, depletionYear, 10);
  const endingEstateTaxReal = calculateEstateTax({
    rrspReal: lastSnap.rrspReal,
    nonRegReal: lastSnap.nonRegReal,
    nonRegAcbReal: lastSnap.nonRegReal > 0 && lastCpiDaily > 0 ? ledger.nonRegAcb / lastCpiDaily : 0,
    province: params.province,
  });
  const endingEstateTaxNominal = endingEstateTaxReal * lastCpiDaily;
  const endingAfterTaxReal = Math.max(0, lastSnap.totalReal - endingEstateTaxReal);
  const endingAfterTaxNominal = Math.max(0, lastSnap.totalNominal - endingEstateTaxNominal);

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
    endingAfterTaxReal,
    endingAfterTaxNominal,
    endingEstateTaxReal,
    endingEstateTaxNominal,
    wealthAt5YrReal: w5.real,
    wealthAt5YrNominal: w5.nominal,
    wealthAt10YrReal: w10.real,
    wealthAt10YrNominal: w10.nominal,
    minTotalNominal,
    minTotalReal,
    tightMonths: Number(tightMonths.toFixed(2)),
    maxRealPortfolioDrawdown,
    maxSp500DrawdownY1to5,
    maxSp500DrawdownY1to10,
    longestUnderwaterMonths,
    totalWithdrawnReal,
    snapshots,
    ...(recordTx && ledger.journal
      ? { transactions: projectTransactions(ledger.journal) }
      : {}),
    ...(recordJournal && ledger.journal ? { journal: ledger.journal } : {}),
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

  const startingInvestableCad = getStartingInvestableCad(params);
  const currentEqWeight = Math.max(0, Math.min(1, params.currentEquityPct));
  const startEquities = startingInvestableCad * currentEqWeight;
  const startCash = startingInvestableCad - startEquities;
  const initialAccounts = initAccountBalances(params);
  const initialAcb = initNonRegAcb(initialAccounts.non_reg, params);

  const recordTx = Boolean(options?.recordTransactions);
  const recordJournal = Boolean(options?.recordJournal);
  const ledger = createDoubleEntryLedger({
    equities: startEquities,
    undeployedCash: startCash,
    cashReserve: params.cashReserveCad,
    accountBalances: initialAccounts,
    nonRegAcb: initialAcb,
    date: startPoint.ym,
    ym: startPoint.ym,
    close: startPoint.close,
    recordJournal: recordTx || recordJournal,
  });

  applyInitialCommandToLedger(ledger, params, {
    date: startPoint.ym,
    ym: startPoint.ym,
    close: startPoint.close,
    cpiFactor: 1,
  });

  const income = createIncomeAccumulator();
  const startingTotalCad = startingInvestableCad + params.cashReserveCad;
  let realPeak = startingTotalCad;
  let localPeakSp500 = startPoint.close;
  let spendingScale = 1.0;
  let tranchesTriggered = 0;
  let reentryMonthsRemaining = 0;
  let reentrySpreadRemaining = 0;
  let reentrySpreadWaitMonths = 0;
  let hasReentered = false;
  const initialWaitForDipMonthly = getEffectiveInitialWaitMonths(params);
  let dipAccelDeploymentComplete =
    params.deploymentStrategy !== 'drawdown_tranches' ||
    (initialWaitForDipMonthly === 0 &&
      Math.abs(params.day1EquityPct - params.equityTargetPct) <= 1e-9);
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

  const startBalances = ledger.accountBalances;
  const snapshots: MonthlySnapshot[] = [
    {
      monthIndex: 0,
      yearNumber: 0,
      ym: startPoint.ym,
      equitiesNominal: ledger.equities,
      cashReserveNominal: ledger.cashReserve,
      undeployedCashNominal: ledger.undeployedCash,
      totalNominal: startingTotalCad,
      nonRegNominal: startBalances.non_reg,
      tfsaNominal: startBalances.tfsa,
      rrspNominal: startBalances.rrsp,
      annualExpenseNominal: params.annualSpendingCad,
      equitiesReal: ledger.equities,
      cashReserveReal: ledger.cashReserve,
      undeployedCashReal: ledger.undeployedCash,
      totalReal: startingTotalCad,
      nonRegReal: startBalances.non_reg,
      tfsaReal: startBalances.tfsa,
      rrspReal: startBalances.rrsp,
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
    const scheduledExpenses = generateScheduledCommandsForStep(
      options?.scheduledExpenses ?? [],
      point.ym,
      'monthly',
      dailySeries?.[findDailyMonthEndIndex(dailySeries, series[startIdx].ym)]?.date ??
        `${series[startIdx].ym}-${String(new Date(Date.UTC(series[startIdx].year, series[startIdx].month, 0)).getUTCDate()).padStart(2, '0')}`,
    );
    const out = stepSingleMonth({
      ledger,
      monthOffset: m,
      point,
      localPeakSp500,
      triggerLocalPeak,
      triggerLocalPeakDate,
      realPeak,
      spendingScale,
      tranchesTriggered,
      reentryMonthsRemaining,
      reentrySpreadRemaining,
      reentrySpreadWaitMonths,
      drawdownExitArmed,
      hasReentered,
      dipAccelDeploymentComplete,
      dipBuyAthSellState,
      params,
      nasdaqLookup,
      scheduledExpenses,
      income,
    });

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
    dipAccelDeploymentComplete = out.dipAccelDeploymentComplete;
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

  if (recordTx || recordJournal) {
    const lastPt = series[startIdx + simMonths];
    flushIncomeOnLedger(
      ledger,
      income,
      {
        date: lastPt.ym,
        ym: lastPt.ym,
        close: lastPt.close,
        cpiFactor: Math.pow(1 + params.inflationRate, simMonths / 12),
      },
      true,
    );
  }

  const lastSnap = snapshots[snapshots.length - 1];
  const w5 = extractMilestoneWealth(snapshots, depletionYear, 5);
  const w10 = extractMilestoneWealth(snapshots, depletionYear, 10);
  const finalCpiMonthly = Math.pow(1 + params.inflationRate, simMonths / 12);
  const endingEstateTaxReal = calculateEstateTax({
    rrspReal: lastSnap.rrspReal,
    nonRegReal: lastSnap.nonRegReal,
    nonRegAcbReal: lastSnap.nonRegReal > 0 && finalCpiMonthly > 0 ? ledger.nonRegAcb / finalCpiMonthly : 0,
    province: params.province,
  });
  const endingEstateTaxNominal = endingEstateTaxReal * finalCpiMonthly;
  const endingAfterTaxReal = Math.max(0, lastSnap.totalReal - endingEstateTaxReal);
  const endingAfterTaxNominal = Math.max(0, lastSnap.totalNominal - endingEstateTaxNominal);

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
    endingAfterTaxReal,
    endingAfterTaxNominal,
    endingEstateTaxReal,
    endingEstateTaxNominal,
    wealthAt5YrReal: w5.real,
    wealthAt5YrNominal: w5.nominal,
    wealthAt10YrReal: w10.real,
    wealthAt10YrNominal: w10.nominal,
    minTotalNominal,
    minTotalReal,
    tightMonths: Number(tightMonths.toFixed(2)),
    maxRealPortfolioDrawdown,
    maxSp500DrawdownY1to5,
    maxSp500DrawdownY1to10,
    longestUnderwaterMonths,
    totalWithdrawnReal,
    snapshots,
    ...(recordTx && ledger.journal
      ? { transactions: projectTransactions(ledger.journal) }
      : {}),
    ...(recordJournal && ledger.journal ? { journal: ledger.journal } : {}),
  };
}

export interface GauntletCohortSlot {
  seriesIndex: number;
  startYm: string;
  startYear: number;
  isPartial: boolean;
  availableMonths: number;
}

export function getGauntletCohortSlots(
  series: MonthlyPoint[],
  horizonYears: number,
): GauntletCohortSlot[] {
  const slots: GauntletCohortSlot[] = [];
  const targetMonths = Math.max(12, Math.round(horizonYears * 12));
  const seenYears = new Set<number>();

  for (let i = 0; i < series.length - 12; i += 1) {
    const pt = series[i];
    if (pt.year < 1928) continue;
    if (seenYears.has(pt.year)) continue;
    seenYears.add(pt.year);

    const availableMonths = Math.max(0, series.length - 1 - i);
    slots.push({
      seriesIndex: i,
      startYm: pt.ym,
      startYear: pt.year,
      isPartial: availableMonths < targetMonths,
      availableMonths,
    });
  }

  return slots;
}

function extractMilestoneWealth(
  snapshots: MonthlySnapshot[],
  depletionYear: number | null,
  targetYears: 5 | 10,
): { real: number | null; nominal: number | null } {
  const targetMonth = targetYears * 12;
  const snap = snapshots.find((s) => s.monthIndex === targetMonth);
  if (snap) {
    return { real: snap.totalReal, nominal: snap.totalNominal };
  }
  if (depletionYear !== null && depletionYear <= targetYears) {
    return { real: 0, nominal: 0 };
  }
  return { real: null, nominal: null };
}

function medianNullable(values: Array<number | null | undefined>): number | null {
  const valid = values
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  return valid.length > 0 ? percentile(valid, 0.5) : null;
}

export function buildGauntletSummary(
  completeCohorts: CohortResult[],
  partialCohorts: CohortResult[],
): GauntletSummary {
  const survivalCount = completeCohorts.filter((c) => c.survived).length;
  const totalCompleteCount = completeCohorts.length;
  const survivalRate = totalCompleteCount > 0 ? survivalCount / totalCompleteCount : 0;

  const sortedReal = completeCohorts
    .map((c) => c.endingTotalReal)
    .sort((a, b) => a - b);
  const sortedNominal = completeCohorts
    .map((c) => c.endingTotalNominal)
    .sort((a, b) => a - b);
  const sortedAfterTaxReal = completeCohorts
    .map((c) => c.endingAfterTaxReal ?? c.endingTotalReal)
    .sort((a, b) => a - b);
  const sortedAfterTaxNominal = completeCohorts
    .map((c) => c.endingAfterTaxNominal ?? c.endingTotalNominal)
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
    medianEndingAfterTaxReal: percentile(sortedAfterTaxReal, 0.5),
    p10EndingAfterTaxReal: percentile(sortedAfterTaxReal, 0.1),
    worstEndingAfterTaxReal: sortedAfterTaxReal[0] ?? 0,
    medianEndingAfterTaxNominal: percentile(sortedAfterTaxNominal, 0.5),
    p10EndingAfterTaxNominal: percentile(sortedAfterTaxNominal, 0.1),
    worstEndingAfterTaxNominal: sortedAfterTaxNominal[0] ?? 0,
    medianWealthAt5YrReal: medianNullable(completeCohorts.map((c) => c.wealthAt5YrReal)),
    medianWealthAt5YrNominal: medianNullable(completeCohorts.map((c) => c.wealthAt5YrNominal)),
    medianWealthAt10YrReal: medianNullable(completeCohorts.map((c) => c.wealthAt10YrReal)),
    medianWealthAt10YrNominal: medianNullable(completeCohorts.map((c) => c.wealthAt10YrNominal)),
    worstDepletionYear: failedYears.length > 0 ? Math.min(...failedYears) : null,
  };
}

export function sliceCohortToYears(
  cohort: CohortResult,
  viewYears: number,
  tightThresholdPct: number,
  province?: SimulationParams['province'],
): CohortResult {
  if (cohort.snapshots.length === 0) return cohort;

  const targetMonths = Math.max(12, Math.round(viewYears * 12));
  const slicedSnaps = cohort.snapshots.filter((s) => s.monthIndex <= targetMonths);
  if (slicedSnaps.length === 0) return cohort;

  const lastSnap = slicedSnaps[slicedSnaps.length - 1];
  const simMonths = lastSnap.monthIndex;
  const isPartial = simMonths < targetMonths;

  let survived = true;
  let depletionYear: number | null = null;
  let minTotalNominal = slicedSnaps[0].totalNominal;
  let minTotalReal = slicedSnaps[0].totalReal;
  let tightMonths = 0;
  let maxRealPortfolioDrawdown = 0;
  let maxSp500DrawdownY1to5 = 0;
  let maxSp500DrawdownY1to10 = 0;
  let currentUnderwater = 0;
  let longestUnderwaterMonths = 0;
  let totalWithdrawnReal = 0;
  const tightThreshold = cohort.startingTotalCad * tightThresholdPct;

  for (let i = 1; i < slicedSnaps.length; i += 1) {
    const snap = slicedSnaps[i];
    totalWithdrawnReal += snap.withdrawalReal;

    if (snap.totalNominal < minTotalNominal) {
      minTotalNominal = snap.totalNominal;
    }
    if (snap.totalReal < minTotalReal) {
      minTotalReal = snap.totalReal;
    }

    const snapDepleted =
      snap.fundingSource === 'depleted' ||
      (cohort.depletionYear !== null && snap.yearNumber >= cohort.depletionYear && snap.totalNominal <= 1);

    if (survived && !snapDepleted && snap.totalReal < tightThreshold) {
      tightMonths += 1;
    }
    if (snap.portfolioRealDrawdown < maxRealPortfolioDrawdown) {
      maxRealPortfolioDrawdown = snap.portfolioRealDrawdown;
    }
    if (snap.monthIndex <= 60 && snap.sp500Drawdown < maxSp500DrawdownY1to5) {
      maxSp500DrawdownY1to5 = snap.sp500Drawdown;
    }
    if (snap.monthIndex <= 120 && snap.sp500Drawdown < maxSp500DrawdownY1to10) {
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

    if (snapDepleted && survived) {
      survived = false;
      depletionYear = snap.yearNumber;
    }
  }

  const w5 = extractMilestoneWealth(slicedSnaps, depletionYear, 5);
  const w10 = extractMilestoneWealth(slicedSnaps, depletionYear, 10);
  const isFullSnapshot = lastSnap === cohort.snapshots[cohort.snapshots.length - 1];
  let endingEstateTaxReal = cohort.endingEstateTaxReal ?? 0;
  let endingEstateTaxNominal = cohort.endingEstateTaxNominal ?? 0;
  let endingAfterTaxReal = cohort.endingAfterTaxReal ?? lastSnap.totalReal;
  let endingAfterTaxNominal = cohort.endingAfterTaxNominal ?? lastSnap.totalNominal;
  if (!isFullSnapshot) {
    if (province) {
      const fullLastSnap = cohort.snapshots[cohort.snapshots.length - 1];
      const fullNonRegReal = fullLastSnap?.nonRegReal ?? 0;
      const fullGainRatio =
        fullNonRegReal > 0 && cohort.endingTotalReal > 0
          ? Math.max(0, Math.min(1, (cohort.endingEstateTaxReal ?? 0) > 0 ? 0.5 : 0))
          : 0;
      endingEstateTaxReal = calculateEstateTax({
        rrspReal: lastSnap.rrspReal,
        nonRegReal: lastSnap.nonRegReal,
        nonRegAcbReal: lastSnap.nonRegReal * (1 - fullGainRatio),
        province,
      });
      const cpiRatio = lastSnap.totalReal > 0 ? lastSnap.totalNominal / lastSnap.totalReal : 1;
      endingEstateTaxNominal = endingEstateTaxReal * cpiRatio;
      endingAfterTaxReal = Math.max(0, lastSnap.totalReal - endingEstateTaxReal);
      endingAfterTaxNominal = Math.max(0, lastSnap.totalNominal - endingEstateTaxNominal);
    } else {
      endingEstateTaxReal = 0;
      endingEstateTaxNominal = 0;
      endingAfterTaxReal = lastSnap.totalReal;
      endingAfterTaxNominal = lastSnap.totalNominal;
    }
  }

  return {
    ...cohort,
    endYm: lastSnap.ym,
    yearsSimulated: Number((simMonths / 12).toFixed(1)),
    isPartial,
    survived,
    depletionYear,
    endingTotalNominal: lastSnap.totalNominal,
    endingTotalReal: lastSnap.totalReal,
    endingAfterTaxReal,
    endingAfterTaxNominal,
    endingEstateTaxReal,
    endingEstateTaxNominal,
    wealthAt5YrReal: w5.real,
    wealthAt5YrNominal: w5.nominal,
    wealthAt10YrReal: w10.real,
    wealthAt10YrNominal: w10.nominal,
    minTotalNominal,
    minTotalReal,
    tightMonths: Number(tightMonths.toFixed(2)),
    maxRealPortfolioDrawdown,
    maxSp500DrawdownY1to5,
    maxSp500DrawdownY1to10,
    longestUnderwaterMonths,
    totalWithdrawnReal,
    snapshots: slicedSnaps,
  };
}

export function sliceGauntletSummaryToYears(
  summary: GauntletSummary,
  viewYears: number,
  includePartialHorizon: boolean,
  tightThresholdPct: number,
  province?: SimulationParams['province'],
): GauntletSummary {
  const allCohorts = [...summary.completeCohorts, ...summary.partialCohorts].sort(
    (a, b) => a.startYear - b.startYear,
  );
  const completeCohorts: CohortResult[] = [];
  const partialCohorts: CohortResult[] = [];

  for (const cohort of allCohorts) {
    const sliced = sliceCohortToYears(cohort, viewYears, tightThresholdPct, province);
    if (sliced.isPartial && !includePartialHorizon) {
      partialCohorts.push(sliced);
    } else {
      completeCohorts.push(sliced);
    }
  }

  return buildGauntletSummary(completeCohorts, partialCohorts);
}

export function runHistoricalGauntlet(
  series: MonthlyPoint[],
  params: SimulationParams,
  dailySeries?: DailyPoint[],
  nasdaqLookup?: NasdaqLookup,
  scheduledExpenses?: ScheduledExpenseCommand[],
): GauntletSummary {
  const completeCohorts: CohortResult[] = [];
  const partialCohorts: CohortResult[] = [];

  // Sample January of each year (or first month of 1928) so each calendar year is represented once
  const slots = getGauntletCohortSlots(series, params.horizonYears);
  for (const slot of slots) {
    const result = simulateCohort(series, slot.seriesIndex, params, dailySeries, {
      nasdaqLookup,
      scheduledExpenses,
    });
    if (result.isPartial && !params.includePartialHorizon) {
      partialCohorts.push(result);
    } else {
      completeCohorts.push(result);
    }
  }

  return buildGauntletSummary(completeCohorts, partialCohorts);
}
