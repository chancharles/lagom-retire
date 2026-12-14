import rawSimulationConfig from '../../../simulation.config.json';
import { PROVINCE_CODES } from './canadianTax';
import type {
  AccountType,
  AthTriggerIndex,
  CashReserveMode,
  DeploymentStrategy,
  DrawdownReference,
  FilingStatus,
  MarketTimingStrategy,
  ProvinceCode,
  RebalanceMode,
  SimulationGranularity,
  SimulationParams,
  WithdrawalStrategy,
} from './types';

const ACCOUNT_TYPES: readonly AccountType[] = ['non_reg', 'tfsa', 'rrsp'] as const;
const ATH_TRIGGER_INDICES: readonly AthTriggerIndex[] = ['sp500', 'nasdaq'] as const;
const DRAWDOWN_REFERENCES: readonly DrawdownReference[] = ['ath', 'local_peak'] as const;
const FILING_STATUSES: readonly FilingStatus[] = ['single', 'couple'] as const;

const REBALANCE_MODES = ['annual', 'threshold', 'none'] as const;
const DEPLOYMENT_STRATEGIES = [
  'lump_sum',
  'all_cash',
  'dca',
  'drawdown_tranches',
] as const;
const WITHDRAWAL_STRATEGIES = [
  'fixed',
  'cash_bucket',
  'guardrails',
  'cash_bucket_guardrails',
] as const;
const CASH_RESERVE_MODES = ['dynamic_bucket', 'spend_first'] as const;
const MARKET_TIMING_STRATEGIES = [
  'buy_and_hold',
  'drawdown_exit',
  'dip_buy_ath_sell',
] as const;
const SIMULATION_GRANULARITIES = ['monthly', 'daily'] as const;

function readFiniteNumber(obj: Record<string, unknown>, key: keyof SimulationParams): number {
  const val = obj[key];
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    throw new Error(
      `Invalid simulation config: "${String(key)}" must be a finite number (got ${String(val)}).`,
    );
  }
  return val;
}

function readEnumValue<T extends string>(
  obj: Record<string, unknown>,
  key: keyof SimulationParams,
  allowed: readonly T[],
): T {
  const val = obj[key];
  if (typeof val !== 'string' || !(allowed as readonly string[]).includes(val)) {
    throw new Error(
      `Invalid simulation config: "${String(key)}" must be one of [${allowed.join(', ')}] (got ${String(val)}).`,
    );
  }
  return val as T;
}

function readWithdrawalOrder(obj: Record<string, unknown>): AccountType[] {
  const val = obj.withdrawalOrder;
  if (!Array.isArray(val) || val.length !== ACCOUNT_TYPES.length) {
    throw new Error(
      `Invalid simulation config: "withdrawalOrder" must be an array of ${ACCOUNT_TYPES.length} unique account types [${ACCOUNT_TYPES.join(', ')}].`,
    );
  }
  const seen = new Set<string>();
  const result: AccountType[] = [];
  for (const item of val) {
    if (
      typeof item !== 'string' ||
      !(ACCOUNT_TYPES as readonly string[]).includes(item) ||
      seen.has(item)
    ) {
      throw new Error(
        `Invalid simulation config: "withdrawalOrder" must contain each of [${ACCOUNT_TYPES.join(', ')}] exactly once.`,
      );
    }
    seen.add(item);
    result.push(item as AccountType);
  }
  return result;
}

/** Validates and parses a raw JSON object into typed SimulationParams. */
export function parseSimulationParams(raw: unknown): SimulationParams {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('Invalid simulation config: expected a JSON object.');
  }

  const obj = raw as Record<string, unknown>;

  return {
    nonRegCad: readFiniteNumber(obj, 'nonRegCad'),
    nonRegUsd: readFiniteNumber(obj, 'nonRegUsd'),
    fxUsdToCad: readFiniteNumber(obj, 'fxUsdToCad'),
    tfsaCad: readFiniteNumber(obj, 'tfsaCad'),
    rrspCad: readFiniteNumber(obj, 'rrspCad'),
    cashReserveCad: readFiniteNumber(obj, 'cashReserveCad'),

    annualSpendingCad: readFiniteNumber(obj, 'annualSpendingCad'),
    inflationRate: readFiniteNumber(obj, 'inflationRate'),
    horizonYears: readFiniteNumber(obj, 'horizonYears'),
    province: readEnumValue<ProvinceCode>(obj, 'province', PROVINCE_CODES),
    filingStatus: readEnumValue<FilingStatus>(obj, 'filingStatus', FILING_STATUSES),
    endingWealthAfterTax: obj.endingWealthAfterTax === true,
    tightThresholdPct: readFiniteNumber(obj, 'tightThresholdPct'),
    includePartialHorizon: obj.includePartialHorizon === true,
    nonRegUnrealizedGainPct: readFiniteNumber(obj, 'nonRegUnrealizedGainPct'),
    cppOasAnnualCad: readFiniteNumber(obj, 'cppOasAnnualCad'),
    cppOasStartYear: readFiniteNumber(obj, 'cppOasStartYear'),
    otherIncomeAnnualCad: readFiniteNumber(obj, 'otherIncomeAnnualCad'),
    otherIncomeStartYear: readFiniteNumber(obj, 'otherIncomeStartYear'),

    currentEquityPct: readFiniteNumber(obj, 'currentEquityPct'),
    equityTargetPct: readFiniteNumber(obj, 'equityTargetPct'),
    nasdaqEquityPct: readFiniteNumber(obj, 'nasdaqEquityPct'),
    dividendYield: readFiniteNumber(obj, 'dividendYield'),
    nasdaqDividendYield: readFiniteNumber(obj, 'nasdaqDividendYield'),
    cashYield: readFiniteNumber(obj, 'cashYield'),
    mer: readFiniteNumber(obj, 'mer'),
    rebalanceMode: readEnumValue<RebalanceMode>(obj, 'rebalanceMode', REBALANCE_MODES),

    deploymentStrategy: readEnumValue<DeploymentStrategy>(
      obj,
      'deploymentStrategy',
      DEPLOYMENT_STRATEGIES,
    ),
    initialWaitMonths: readFiniteNumber(obj, 'initialWaitMonths'),
    dcaMonths: readFiniteNumber(obj, 'dcaMonths'),
    dcaStepMonths: readFiniteNumber(obj, 'dcaStepMonths'),
    day1EquityPct: readFiniteNumber(obj, 'day1EquityPct'),
    withdrawalStrategy: readEnumValue<WithdrawalStrategy>(
      obj,
      'withdrawalStrategy',
      WITHDRAWAL_STRATEGIES,
    ),
    cashReserveMode: readEnumValue<CashReserveMode>(
      obj,
      'cashReserveMode',
      CASH_RESERVE_MODES,
    ),
    bucketDrawdownThreshold: readFiniteNumber(obj, 'bucketDrawdownThreshold'),
    guardrailCutPct: readFiniteNumber(obj, 'guardrailCutPct'),
    marketTimingStrategy: readEnumValue<MarketTimingStrategy>(
      obj,
      'marketTimingStrategy',
      MARKET_TIMING_STRATEGIES,
    ),
    athTriggerIndex: readEnumValue<AthTriggerIndex>(
      obj,
      'athTriggerIndex',
      ATH_TRIGGER_INDICES,
    ),
    drawdownReference: readEnumValue<DrawdownReference>(
      obj,
      'drawdownReference',
      DRAWDOWN_REFERENCES,
    ),
    drawdownExitDropPct: readFiniteNumber(obj, 'drawdownExitDropPct'),
    drawdownExitReentryMonths: readFiniteNumber(obj, 'drawdownExitReentryMonths'),
    drawdownExitSpreadMonths: readFiniteNumber(obj, 'drawdownExitSpreadMonths'),
    drawdownExitSpreadStepMonths: readFiniteNumber(obj, 'drawdownExitSpreadStepMonths'),
    simulationGranularity: readEnumValue<SimulationGranularity>(
      obj,
      'simulationGranularity',
      SIMULATION_GRANULARITIES,
    ),
    withdrawalOrder: readWithdrawalOrder(obj),
  };
}

export const INITIAL_SIMULATION_PARAMS: SimulationParams =
  parseSimulationParams(rawSimulationConfig);
