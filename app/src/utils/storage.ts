import { INITIAL_SIMULATION_PARAMS, parseSimulationParams } from '../engine/config';
import {
  getStrategyCombinationKey,
  TOP_PER_COMBINATION_LIMIT,
} from '../engine/strategyOptimizer';
import type {
  GridIndexScope,
  OptimizerEvaluationScope,
  OptimizerPriorityMetric,
  SimulationParams,
  ScheduledExpenseCommand,
  YearStrategyResult,
} from '../engine/types';

export const PARAMS_STORAGE_KEY = 'lagom-retire.simulationParams.v1';
export const GRID_SEARCH_STORAGE_KEY = 'lagom-retire.gridSearchResult.v1';
const LEGACY_SCHEDULED_EXPENSES_STORAGE_KEY = 'lagom-retire.scheduledExpenses.v1';

function validateScheduledExpenses(value: unknown): ScheduledExpenseCommand[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is ScheduledExpenseCommand => {
    if (typeof item !== 'object' || item === null) return false;
    const command = item as Record<string, unknown>;
    if (typeof command.id !== 'string' || !command.id) return false;
    if (typeof command.description !== 'string' || command.description.trim().length === 0) {
      return false;
    }

    const validKind =
      command.kind === undefined ||
      command.kind === 'expense' ||
      command.kind === 'taxable_income' ||
      command.kind === 'non_taxable_income';
    if (!validKind) return false;

    const hasValidReal =
      typeof command.amountReal === 'number' &&
      Number.isFinite(command.amountReal) &&
      command.amountReal > 0;
    const hasValidNominal =
      typeof command.amountNominal === 'number' &&
      Number.isFinite(command.amountNominal) &&
      command.amountNominal > 0;
    if (!hasValidReal && !hasValidNominal) return false;

    if (command.frequency === 'periodic') {
      return (
        typeof command.intervalMonths === 'number' &&
        Number.isInteger(command.intervalMonths) &&
        command.intervalMonths >= 1 &&
        typeof command.startYear === 'number' &&
        Number.isFinite(command.startYear) &&
        command.startYear >= 1 &&
        typeof command.endYear === 'number' &&
        Number.isFinite(command.endYear) &&
        command.endYear >= command.startYear
      );
    }

    return (
      (command.frequency === undefined || command.frequency === 'one_time') &&
      ((typeof command.yearsAfterStart === 'number' &&
        Number.isFinite(command.yearsAfterStart) &&
        command.yearsAfterStart >= 0) ||
        (typeof command.date === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(command.date) &&
          !Number.isNaN(Date.parse(`${command.date}T00:00:00Z`))))
    );
  });
}

export interface SavedGridSearch {
  year: number;
  selectedYears?: number[];
  indexScope?: GridIndexScope;
  evaluationScope?: OptimizerEvaluationScope;
  rankingPriority?: OptimizerPriorityMetric[];
  status: 'stopped' | 'done';
  evaluated: number;
  total: number;
  survivedCount: number;
  elapsedMs: number;
  survivingTop: YearStrategyResult[];
  survivingByCombo?: Record<string, YearStrategyResult[]>;
  survivedCountByCombo?: Record<string, number>;
  depletedTop: YearStrategyResult[];
  runParams: SimulationParams;
  savedAt: string;
}

export interface SavedConfiguration {
  params: SimulationParams;
  scheduledExpenses: ScheduledExpenseCommand[];
}

export function loadSavedConfiguration(defaults: SimulationParams): SavedConfiguration {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { params: defaults, scheduledExpenses: [] };
    }
    const raw = window.localStorage.getItem(PARAMS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) as unknown : null;
    const saved = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
    let scheduledExpenses = validateScheduledExpenses(saved.scheduledExpenses);
    // Migrate schedules written by earlier versions into the main configuration record.
    if (scheduledExpenses.length === 0) {
      try {
        const legacy = window.localStorage.getItem(LEGACY_SCHEDULED_EXPENSES_STORAGE_KEY);
        if (legacy) scheduledExpenses = validateScheduledExpenses(JSON.parse(legacy));
      } catch {
        // Ignore malformed schedules saved by an earlier version.
      }
    }
    if (saved.deploymentStrategy === 'glidepath') {
      saved.deploymentStrategy = defaults.deploymentStrategy;
    }
    return {
      params: parseSimulationParams({ ...defaults, ...saved }),
      scheduledExpenses,
    };
  } catch {
    return { params: defaults, scheduledExpenses: [] };
  }
}

export function loadSavedParams(defaults: SimulationParams): SimulationParams {
  return loadSavedConfiguration(defaults).params;
}

export function saveConfiguration(
  params: SimulationParams,
  scheduledExpenses: ScheduledExpenseCommand[],
  defaults: SimulationParams,
): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    if (JSON.stringify(params) === JSON.stringify(defaults) && scheduledExpenses.length === 0) {
      window.localStorage.removeItem(PARAMS_STORAGE_KEY);
      window.localStorage.removeItem(LEGACY_SCHEDULED_EXPENSES_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(PARAMS_STORAGE_KEY, JSON.stringify({ ...params, scheduledExpenses }));
    window.localStorage.removeItem(LEGACY_SCHEDULED_EXPENSES_STORAGE_KEY);
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function saveParams(params: SimulationParams, defaults: SimulationParams): void {
  saveConfiguration(params, [], defaults);
}

export function clearSavedParams(): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    window.localStorage.removeItem(PARAMS_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export function loadSavedGridSearch(): SavedGridSearch | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return null;
    }
    const raw = window.localStorage.getItem(GRID_SEARCH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.year !== 'number' ||
      (obj.status !== 'stopped' && obj.status !== 'done') ||
      typeof obj.evaluated !== 'number' ||
      typeof obj.total !== 'number' ||
      typeof obj.survivedCount !== 'number' ||
      typeof obj.elapsedMs !== 'number' ||
      !Array.isArray(obj.survivingTop) ||
      !Array.isArray(obj.depletedTop)
    ) {
      return null;
    }
    if (
      typeof obj.runParams !== 'object' ||
      obj.runParams === null ||
      Array.isArray(obj.runParams)
    ) {
      return null;
    }
    const rawRunParams = obj.runParams as Record<string, unknown>;
    if (rawRunParams.deploymentStrategy === 'glidepath') {
      return null;
    }
    const runParams = parseSimulationParams({
      ...INITIAL_SIMULATION_PARAMS,
      ...rawRunParams,
    });
    const indexScope: GridIndexScope =
      obj.indexScope === 'sp500' ||
      obj.indexScope === 'nasdaq' ||
      obj.indexScope === 'both'
        ? obj.indexScope
        : 'both';
    const evaluationScope: OptimizerEvaluationScope =
      obj.evaluationScope === 'all_years' ? 'all_years' : 'single_year';
    const rawPriority = obj.rankingPriority;
    const isValidPriority =
      Array.isArray(rawPriority) &&
      rawPriority.length === 2 &&
      rawPriority.includes('wealth') &&
      rawPriority.includes('min_tight_years');
    const rankingPriority: OptimizerPriorityMetric[] = isValidPriority
      ? (rawPriority as OptimizerPriorityMetric[])
      : ['wealth', 'min_tight_years'];
    const normalizeRows = (rows: unknown[]): YearStrategyResult[] =>
      rows
        .filter((item) => {
          const r = item as Record<string, unknown>;
          return r && typeof r === 'object' && r.deploymentStrategy !== 'glidepath';
        })
        .map((item) => {
          const r = item as Record<string, unknown>;
          return {
            ...(r as unknown as YearStrategyResult),
            tightMonths: typeof r.tightMonths === 'number' ? r.tightMonths : 0,
          };
        });
    const normalizedSurvivingTop = normalizeRows(obj.survivingTop).slice(
      0,
      TOP_PER_COMBINATION_LIMIT,
    );

    const survivingByCombo: Record<string, YearStrategyResult[]> = {};
    const rawByCombo = obj.survivingByCombo;
    if (
      typeof rawByCombo === 'object' &&
      rawByCombo !== null &&
      !Array.isArray(rawByCombo)
    ) {
      for (const [key, val] of Object.entries(rawByCombo)) {
        if (key.startsWith('glidepath__') || !Array.isArray(val)) continue;
        const rows = normalizeRows(val).slice(0, TOP_PER_COMBINATION_LIMIT);
        if (rows.length > 0) {
          survivingByCombo[key] = rows;
        }
      }
    } else {
      for (const row of normalizedSurvivingTop) {
        const key = getStrategyCombinationKey(
          row.deploymentStrategy,
          row.marketTimingStrategy,
        );
        const list = survivingByCombo[key] ?? [];
        if (list.length < TOP_PER_COMBINATION_LIMIT) {
          list.push(row);
          survivingByCombo[key] = list;
        }
      }
    }

    const survivedCountByCombo: Record<string, number> = {};
    const rawCounts = obj.survivedCountByCombo;
    if (
      typeof rawCounts === 'object' &&
      rawCounts !== null &&
      !Array.isArray(rawCounts)
    ) {
      for (const [key, val] of Object.entries(rawCounts)) {
        if (key.startsWith('glidepath__')) continue;
        if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
          survivedCountByCombo[key] = val;
        }
      }
    } else {
      for (const [key, rows] of Object.entries(survivingByCombo)) {
        survivedCountByCombo[key] = rows.length;
      }
    }

    const rawSelectedYears = obj.selectedYears;
    const selectedYears: number[] | undefined = Array.isArray(rawSelectedYears)
      ? Array.from(
          new Set(
            rawSelectedYears.filter(
              (y): y is number => typeof y === 'number' && Number.isInteger(y),
            ),
          ),
        ).sort((a, b) => a - b)
      : evaluationScope === 'single_year'
        ? [obj.year]
        : undefined;

    return {
      year: obj.year,
      ...(selectedYears ? { selectedYears } : {}),
      indexScope,
      evaluationScope,
      rankingPriority,
      status: obj.status,
      evaluated: obj.evaluated,
      total: obj.total,
      survivedCount: obj.survivedCount,
      elapsedMs: obj.elapsedMs,
      survivingTop: normalizedSurvivingTop,
      survivingByCombo,
      survivedCountByCombo,
      depletedTop: normalizeRows(obj.depletedTop),
      runParams,
      savedAt: typeof obj.savedAt === 'string' ? obj.savedAt : '',
    };
  } catch {
    return null;
  }
}

export function saveGridSearch(data: SavedGridSearch): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    window.localStorage.setItem(GRID_SEARCH_STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function clearSavedGridSearch(): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    window.localStorage.removeItem(GRID_SEARCH_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}
