import { describe, expect, it } from 'vitest';
import rawSimulationConfig from '../../../simulation.config.json';
import {
  FEDERAL_BRACKETS,
  PROVINCE_CODES,
  PROVINCIAL_TAX_CONFIG,
} from './canadianTax';
import { INITIAL_SIMULATION_PARAMS, parseSimulationParams } from './config';
import { parseModelJson, serializeModelJson } from './modelJson';

describe('simulation.config.json loader & validator', () => {
  it('loads baseline defaults cleanly from simulation.config.json', () => {
    const { taxBrackets: _taxBrackets, ...expectedParams } = rawSimulationConfig;
    expect(INITIAL_SIMULATION_PARAMS).toEqual(expectedParams);
    expect(INITIAL_SIMULATION_PARAMS.simulationGranularity).toBe('daily');
    expect(INITIAL_SIMULATION_PARAMS.withdrawalOrder).toEqual(['non_reg', 'rrsp', 'tfsa']);
    expect(INITIAL_SIMULATION_PARAMS.athTriggerIndex).toBe('sp500');
    expect(INITIAL_SIMULATION_PARAMS.drawdownReference).toBe('ath');
  });

  it('loads federal and all provincial tax brackets from simulation.config.json', () => {
    expect(FEDERAL_BRACKETS.length).toBeGreaterThanOrEqual(5);
    expect(FEDERAL_BRACKETS[FEDERAL_BRACKETS.length - 1].upTo).toBe(Infinity);
    for (const code of PROVINCE_CODES) {
      const cfg = PROVINCIAL_TAX_CONFIG[code];
      expect(cfg.brackets.length).toBeGreaterThanOrEqual(3);
      expect(cfg.brackets[cfg.brackets.length - 1].upTo).toBe(Infinity);
      expect(cfg.bpa).toBeGreaterThan(0);
    }
  });

  it('rejects non-object inputs', () => {
    expect(() => parseSimulationParams(null)).toThrow(/expected a JSON object/i);
    expect(() => parseSimulationParams([])).toThrow(/expected a JSON object/i);
    expect(() => parseSimulationParams('bad')).toThrow(/expected a JSON object/i);
  });

  it('rejects missing or non-finite numeric fields', () => {
    const missingField = { ...INITIAL_SIMULATION_PARAMS } as Record<string, unknown>;
    delete missingField.annualSpendingCad;
    expect(() => parseSimulationParams(missingField)).toThrow(/annualSpendingCad/);

    const nanField = { ...INITIAL_SIMULATION_PARAMS, horizonYears: Number.NaN };
    expect(() => parseSimulationParams(nanField)).toThrow(/horizonYears/);

    const badReentry = {
      ...INITIAL_SIMULATION_PARAMS,
      drawdownExitReentryMonths: Number.NaN,
    };
    expect(() => parseSimulationParams(badReentry)).toThrow(/drawdownExitReentryMonths/);

    const badDay1Pct = {
      ...INITIAL_SIMULATION_PARAMS,
      day1EquityPct: Number.NaN,
    };
    expect(() => parseSimulationParams(badDay1Pct)).toThrow(/day1EquityPct/);

    const badCurrentPct = {
      ...INITIAL_SIMULATION_PARAMS,
      currentEquityPct: Number.NaN,
    };
    expect(() => parseSimulationParams(badCurrentPct)).toThrow(/currentEquityPct/);

    const badOtherIncome = {
      ...INITIAL_SIMULATION_PARAMS,
      otherIncomeAnnualCad: Number.NaN,
    };
    expect(() => parseSimulationParams(badOtherIncome)).toThrow(/otherIncomeAnnualCad/);

    const badDcaStep = {
      ...INITIAL_SIMULATION_PARAMS,
      dcaStepMonths: Number.NaN,
    };
    expect(() => parseSimulationParams(badDcaStep)).toThrow(/dcaStepMonths/);

    const badExitDropPct = {
      ...INITIAL_SIMULATION_PARAMS,
      drawdownExitDropPct: Number.NaN,
    };
    expect(() => parseSimulationParams(badExitDropPct)).toThrow(/drawdownExitDropPct/);

    const badExitSpread = {
      ...INITIAL_SIMULATION_PARAMS,
      drawdownExitSpreadMonths: Number.NaN,
    };
    expect(() => parseSimulationParams(badExitSpread)).toThrow(/drawdownExitSpreadMonths/);
  });

  it('rejects invalid enum values', () => {
    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        rebalanceMode: 'quarterly',
      }),
    ).toThrow(/rebalanceMode/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        deploymentStrategy: 'martingale',
      }),
    ).toThrow(/deploymentStrategy/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        withdrawalStrategy: 'magic',
      }),
    ).toThrow(/withdrawalStrategy/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        cashReserveMode: 'hoard',
      }),
    ).toThrow(/cashReserveMode/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        marketTimingStrategy: 'crystal_ball',
      }),
    ).toThrow(/marketTimingStrategy/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        simulationGranularity: 'weekly',
      }),
    ).toThrow(/simulationGranularity/);

    const custom = parseSimulationParams({
      ...INITIAL_SIMULATION_PARAMS,
      marketTimingStrategy: 'dip_buy_ath_sell',
      simulationGranularity: 'monthly',
      withdrawalOrder: ['tfsa', 'non_reg', 'rrsp'],
    });
    expect(custom.marketTimingStrategy).toBe('dip_buy_ath_sell');
    expect(custom.simulationGranularity).toBe('monthly');
    expect(custom.withdrawalOrder).toEqual(['tfsa', 'non_reg', 'rrsp']);
  });

  it('rejects invalid withdrawalOrder arrays', () => {
    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        withdrawalOrder: ['non_reg', 'tfsa'],
      }),
    ).toThrow(/withdrawalOrder/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        withdrawalOrder: ['non_reg', 'non_reg', 'tfsa'],
      }),
    ).toThrow(/withdrawalOrder/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        withdrawalOrder: ['non_reg', 'fhsa', 'tfsa'],
      }),
    ).toThrow(/withdrawalOrder/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        withdrawalOrder: 'non_reg',
      }),
    ).toThrow(/withdrawalOrder/);
  });

  it('validates province, filingStatus, and nonRegUnrealizedGainPct', () => {
    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        province: 'NY',
      }),
    ).toThrow(/province/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        filingStatus: 'household',
      }),
    ).toThrow(/filingStatus/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        nonRegUnrealizedGainPct: Number.NaN,
      }),
    ).toThrow(/nonRegUnrealizedGainPct/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        nasdaqEquityPct: Number.NaN,
      }),
    ).toThrow(/nasdaqEquityPct/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        nasdaqDividendYield: Number.NaN,
      }),
    ).toThrow(/nasdaqDividendYield/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        athTriggerIndex: 'dow',
      }),
    ).toThrow(/athTriggerIndex/);

    expect(() =>
      parseSimulationParams({
        ...INITIAL_SIMULATION_PARAMS,
        drawdownReference: 'rolling_52w',
      }),
    ).toThrow(/drawdownReference/);
  });

  it('serializes and parses exported model JSON with optional selectedStartYm', () => {
    const json = serializeModelJson(
      { ...INITIAL_SIMULATION_PARAMS, equityTargetPct: 0.85 },
      '2007-10',
    );
    const parsed = parseModelJson(json);
    expect(parsed.selectedStartYm).toBe('2007-10');
    expect(parsed.params.equityTargetPct).toBe(0.85);

    // Accepts partial bare params object and fills defaults
    const partial = parseModelJson(JSON.stringify({ annualSpendingCad: 60_000 }));
    expect(partial.selectedStartYm).toBeUndefined();
    expect(partial.params.annualSpendingCad).toBe(60_000);
    expect(partial.params.horizonYears).toBe(INITIAL_SIMULATION_PARAMS.horizonYears);

    expect(() => parseModelJson('not-json')).toThrow(/Invalid JSON/i);
    expect(() =>
      parseModelJson(
        JSON.stringify({ selectedStartYm: '2007', params: INITIAL_SIMULATION_PARAMS }),
      ),
    ).toThrow(/selectedStartYm/);
  });
});
