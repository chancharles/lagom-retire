import { INITIAL_SIMULATION_PARAMS, parseSimulationParams } from '../engine/config';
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
  indexScope?: GridIndexScope;
  evaluationScope?: OptimizerEvaluationScope;
  rankingPriority?: OptimizerPriorityMetric[];
  status: 'stopped' | 'done';
  evaluated: number;
  total: number;
  survivedCount: number;
  elapsedMs: number;
  survivingTop: YearStrategyResult[];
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
    const runParams = parseSimulationParams({
      ...INITIAL_SIMULATION_PARAMS,
      ...(obj.runParams as Record<string, unknown>),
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
      rows.map((item) => {
        const r = item as Record<string, unknown>;
        return {
          ...(r as unknown as YearStrategyResult),
          tightMonths: typeof r.tightMonths === 'number' ? r.tightMonths : 0,
        };
      });
    return {
      year: obj.year,
      indexScope,
      evaluationScope,
      rankingPriority,
      status: obj.status,
      evaluated: obj.evaluated,
      total: obj.total,
      survivedCount: obj.survivedCount,
      elapsedMs: obj.elapsedMs,
      survivingTop: normalizeRows(obj.survivingTop),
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
