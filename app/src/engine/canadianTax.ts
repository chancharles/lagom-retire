import rawSimulationConfig from '../../../simulation.config.json';
import type { AccountType, FilingStatus, ProvinceCode } from './types';

export interface TaxBracket {
  upTo: number;
  rate: number;
}

export interface ProvincialTaxConfig {
  label: string;
  bpa: number;
  brackets: TaxBracket[];
  federalAbatement?: number;
}

interface RawTaxBracket {
  upTo: number | null;
  rate: number;
}

interface RawProvincialTaxConfig {
  label: string;
  bpa: number;
  brackets: RawTaxBracket[];
  federalAbatement?: number;
}

interface RawTaxBracketsConfig {
  federal: {
    bpa: number;
    brackets: RawTaxBracket[];
  };
  provinces: Record<ProvinceCode, RawProvincialTaxConfig>;
}

export const PROVINCE_CODES: readonly ProvinceCode[] = [
  'ON',
  'BC',
  'AB',
  'QC',
  'MB',
  'SK',
  'NS',
  'NB',
  'NL',
  'PE',
] as const;

function normalizeBrackets(raw: readonly RawTaxBracket[]): TaxBracket[] {
  return raw.map((b) => ({
    upTo: b.upTo === null ? Infinity : b.upTo,
    rate: b.rate,
  }));
}

const rawTaxBrackets = (
  rawSimulationConfig as unknown as { taxBrackets: RawTaxBracketsConfig }
).taxBrackets;

export const FEDERAL_BPA: number = rawTaxBrackets.federal.bpa;

export const FEDERAL_BRACKETS: TaxBracket[] = normalizeBrackets(
  rawTaxBrackets.federal.brackets,
);

export const PROVINCIAL_TAX_CONFIG: Record<ProvinceCode, ProvincialTaxConfig> =
  PROVINCE_CODES.reduce(
    (acc, code) => {
      const cfg = rawTaxBrackets.provinces[code];
      acc[code] = {
        label: cfg.label,
        bpa: cfg.bpa,
        brackets: normalizeBrackets(cfg.brackets),
        ...(cfg.federalAbatement !== undefined
          ? { federalAbatement: cfg.federalAbatement }
          : {}),
      };
      return acc;
    },
    {} as Record<ProvinceCode, ProvincialTaxConfig>,
  );

export const PROVINCE_LABELS: Record<ProvinceCode, string> =
  PROVINCE_CODES.reduce(
    (acc, code) => {
      acc[code] = PROVINCIAL_TAX_CONFIG[code].label;
      return acc;
    },
    {} as Record<ProvinceCode, string>,
  );

/** Format a bracket list into readable income ranges and percentage strings for tooltips. */
export function formatBracketLines(
  brackets: readonly TaxBracket[],
): Array<{ range: string; ratePct: string }> {
  const fmtCad = (n: number) => `$${Math.round(n).toLocaleString('en-CA')}`;
  let prev = 0;
  return brackets.map((b) => {
    const range =
      b.upTo === Infinity
        ? `> ${fmtCad(prev)}`
        : `${fmtCad(prev)} – ${fmtCad(b.upTo)}`;
    prev = b.upTo;
    const ratePct = `${Number((b.rate * 100).toFixed(2))}%`;
    return { range, ratePct };
  });
}

function computeBracketTax(
  income: number,
  bpa: number,
  brackets: readonly TaxBracket[],
): number {
  if (income <= 0) return 0;
  let tax = 0;
  let prevCap = 0;
  for (const b of brackets) {
    if (income <= prevCap) break;
    const taxableInBracket = Math.min(income, b.upTo) - prevCap;
    tax += taxableInBracket * b.rate;
    prevCap = b.upTo;
  }
  const bpaCredit = bpa * brackets[0].rate;
  return Math.max(0, tax - bpaCredit);
}

function calculateSingleTax(income: number, province: ProvinceCode): number {
  if (income <= 0) return 0;
  const fedTax = computeBracketTax(income, FEDERAL_BPA, FEDERAL_BRACKETS);
  const prov = PROVINCIAL_TAX_CONFIG[province];
  const provTax = computeBracketTax(income, prov.bpa, prov.brackets);
  const abatement = prov.federalAbatement ?? 0;
  return fedTax * (1 - abatement) + provTax;
}

/**
 * Compute annual Canadian income tax (Federal + Provincial) in today's dollars.
 * Couple mode models 50/50 income splitting between spouses.
 */
export function calculateCanadianTax(
  taxableIncomeReal: number,
  province: ProvinceCode,
  filingStatus: FilingStatus,
): number {
  if (taxableIncomeReal <= 0) return 0;
  if (filingStatus === 'couple') {
    return 2 * calculateSingleTax(taxableIncomeReal / 2, province);
  }
  return calculateSingleTax(taxableIncomeReal, province);
}

/**
 * Estimate Canadian deemed-disposition terminal tax (in today's real dollars)
 * on a single final return: 100% of remaining RRSP/RRIF plus 50% of unrealized
 * Non-Reg capital gains above ACB. TFSA and Cash Reserve pass tax-free.
 */
export function calculateEstateTax(input: {
  rrspReal: number;
  nonRegReal: number;
  nonRegAcbReal: number;
  province: ProvinceCode;
}): number {
  const rrspTaxable = Math.max(0, input.rrspReal);
  const nonRegGain = Math.max(0, input.nonRegReal - Math.max(0, input.nonRegAcbReal));
  const taxableIncomeReal = rrspTaxable + nonRegGain * 0.5;
  return calculateCanadianTax(taxableIncomeReal, input.province, 'single');
}

/**
 * Fraction of a gross withdrawal that is included in Canadian taxable income:
 * - TFSA: 0%
 * - RRSP / RRIF: 100%
 * - Non-Registered: 50% of the unrealized gain ratio (1 - ACB / balance)
 */
export function getAccountInclusionRate(
  account: AccountType,
  nonRegGainRatio: number,
): number {
  if (account === 'tfsa') return 0;
  if (account === 'rrsp') return 1;
  return 0.5 * Math.max(0, Math.min(1, nonRegGainRatio));
}

export interface SolveGrossWithdrawalInput {
  targetNetReal: number;
  maxGrossReal: number;
  ytdTaxableIncomeReal: number;
  inclusionRate: number;
  province: ProvinceCode;
  filingStatus: FilingStatus;
}

export interface SolveGrossWithdrawalResult {
  grossReal: number;
  netReal: number;
  taxReal: number;
  taxableAddedReal: number;
}

/**
 * Solve for the gross withdrawal (in today's dollars) needed to deliver `targetNetReal`
 * after incremental Canadian income tax on top of `ytdTaxableIncomeReal`.
 */
export function solveGrossWithdrawal(
  input: SolveGrossWithdrawalInput,
): SolveGrossWithdrawalResult {
  const {
    targetNetReal,
    maxGrossReal,
    ytdTaxableIncomeReal,
    inclusionRate,
    province,
    filingStatus,
  } = input;

  if (targetNetReal <= 0 || maxGrossReal <= 0) {
    return { grossReal: 0, netReal: 0, taxReal: 0, taxableAddedReal: 0 };
  }

  if (inclusionRate <= 0) {
    const grossReal = Math.min(maxGrossReal, targetNetReal);
    return { grossReal, netReal: grossReal, taxReal: 0, taxableAddedReal: 0 };
  }

  const baseTax = calculateCanadianTax(ytdTaxableIncomeReal, province, filingStatus);
  const netForGross = (g: number): number => {
    const incrementalTax =
      calculateCanadianTax(
        ytdTaxableIncomeReal + g * inclusionRate,
        province,
        filingStatus,
      ) - baseTax;
    return g - incrementalTax;
  };

  const maxPossibleNet = netForGross(maxGrossReal);
  if (maxPossibleNet <= targetNetReal) {
    const taxReal = maxGrossReal - maxPossibleNet;
    return {
      grossReal: maxGrossReal,
      netReal: maxPossibleNet,
      taxReal,
      taxableAddedReal: maxGrossReal * inclusionRate,
    };
  }

  let lo = Math.min(maxGrossReal, targetNetReal);
  let hi = maxGrossReal;
  for (let i = 0; i < 28; i += 1) {
    const mid = (lo + hi) * 0.5;
    if (netForGross(mid) < targetNetReal) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const grossReal = (lo + hi) * 0.5;
  const netReal = netForGross(grossReal);
  const taxReal = grossReal - netReal;
  return {
    grossReal,
    netReal,
    taxReal,
    taxableAddedReal: grossReal * inclusionRate,
  };
}
