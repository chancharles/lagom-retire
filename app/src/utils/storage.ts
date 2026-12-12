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
export const SCHEDULED_EXPENSES_STORAGE_KEY = 'lagom-retire.scheduledExpenses.v1';

export function loadScheduledExpenses(): ScheduledExpenseCommand[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return [];
    const raw = window.localStorage.getItem(SCHEDULED_EXPENSES_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is ScheduledExpenseCommand => {
      if (typeof item !== 'object' || item === null) return false;
      const command = item as Record<string, unknown>;
      return (
        typeof command.id === 'string' &&
        typeof command.date === 'string' &&
        /^\d{4}-\d{2}-\d{2}$/.test(command.date) &&
        !Number.isNaN(Date.parse(`${command.date}T00:00:00Z`)) &&
        typeof command.description === 'string' &&
        command.description.trim().length > 0 &&
        typeof command.amountNominal === 'number' &&
        Number.isFinite(command.amountNominal) &&
        command.amountNominal > 0
      );
    });
  } catch {
    return [];
  }
}

export function saveScheduledExpenses(commands: ScheduledExpenseCommand[]): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (commands.length === 0) {
      window.localStorage.removeItem(SCHEDULED_EXPENSES_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(SCHEDULED_EXPENSES_STORAGE_KEY, JSON.stringify(commands));
  } catch {
    // Ignore storage quota or private-mode errors
  }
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

export function loadSavedParams(defaults: SimulationParams): SimulationParams {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return defaults;
    }
    const raw = window.localStorage.getItem(PARAMS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return defaults;
    }
    return parseSimulationParams({ ...defaults, ...(parsed as Record<string, unknown>) });
  } catch {
    return defaults;
  }
}

export function saveParams(params: SimulationParams, defaults: SimulationParams): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return;
    }
    if (JSON.stringify(params) === JSON.stringify(defaults)) {
      window.localStorage.removeItem(PARAMS_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(PARAMS_STORAGE_KEY, JSON.stringify(params));
  } catch {
    // Ignore storage quota or private-mode errors
  }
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
