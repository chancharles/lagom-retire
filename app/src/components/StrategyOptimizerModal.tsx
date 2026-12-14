import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Calendar,
  ChevronLeft,
  ChevronRight,
  GripVertical,
  Info,
  Loader2,
  Play,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Square,
  Trophy,
  X,
} from 'lucide-react';
import {
  DEFAULT_OPTIMIZER_PRIORITY,
  STRATEGY_COMBINATION_OPTIONS,
  TOP_PER_COMBINATION_LIMIT,
  buildDeploymentGridEntries,
  evaluateGridEntry,
  evaluateGridEntryAllYears,
  evaluateStrategiesAcrossAllYears,
  evaluateStrategiesForYear,
  getAllStartIndices,
  getCompleteStartIndices,
  getAvailableStartYears,
  getStartingInvestableCad,
  getSortedCombinationFilterOptions,
  getStrategyCombinationKey,
  rankFilteredSurvivingResults,
  sortDepletedResults,
  sortSurvivingResults,
  type GridSearchEntry,
  type StrategyCombinationKey,
} from '../engine/simulator';
import type {
  DailyPoint,
  GridIndexScope,
  MonthlyPoint,
  NasdaqLookup,
  OptimizerEvaluationScope,
  OptimizerPriorityMetric,
  SimulationParams,
  YearStrategyResult,
} from '../engine/types';
import { formatCad, formatDuration, formatPct } from '../utils/format';
import {
  clearSavedGridSearch,
  loadSavedGridSearch,
  saveGridSearch,
} from '../utils/storage';
import { OptimizerWorkerPool } from '../utils/optimizerWorkerPool';

interface StrategyOptimizerModalProps {
  open: boolean;
  onClose: () => void;
  series: MonthlyPoint[];
  dailySeries?: DailyPoint[];
  nasdaqSeries?: MonthlyPoint[];
  nasdaqDailySeries?: DailyPoint[];
  nasdaqLookup?: NasdaqLookup;
  params: SimulationParams;
  realMode: boolean;
  selectedStartYm: string;
  onApplyStrategy: (patch: Partial<SimulationParams>) => void;
  onApplyAndReplay: (patch: Partial<SimulationParams>, startYm: string) => void;
}

const CRISIS_YEARS = [1929, 1966, 1973, 2000, 2007, 2020, 2022];

const PRIORITY_META: Record<
  OptimizerPriorityMetric,
  { label: string; hint: string }
> = {
  wealth: { label: 'Resulting Wealth', hint: 'Higher ending wealth' },
  min_tight_years: { label: 'Minimum Tight Years', hint: 'Fewer tight yrs' },
};

function resolveInitialYear(selectedStartYm: string, availableYears: number[]): number {
  const parsed = Number(selectedStartYm.slice(0, 4));
  if (Number.isFinite(parsed) && availableYears.includes(parsed)) {
    return parsed;
  }
  if (availableYears.includes(1966)) {
    return 1966;
  }
  return availableYears[0] ?? 1928;
}

function resolveDefaultIndexScope(nasdaqEquityPct: number): GridIndexScope {
  if (nasdaqEquityPct <= 0) return 'sp500';
  if (nasdaqEquityPct >= 1) return 'nasdaq';
  return 'both';
}

export function StrategyOptimizerModal({
  open,
  onClose,
  series,
  dailySeries,
  nasdaqSeries,
  nasdaqDailySeries,
  nasdaqLookup,
  params,
  realMode,
  selectedStartYm,
  onApplyStrategy,
  onApplyAndReplay,
}: StrategyOptimizerModalProps) {
  const optimizerPoolRef = useRef<OptimizerWorkerPool | null>(null);
  const initedDatasetsRef = useRef<{
    series: MonthlyPoint[];
    dailySeries?: DailyPoint[];
    nasdaqSeries?: MonthlyPoint[];
    nasdaqDailySeries?: DailyPoint[];
  } | null>(null);
  const availableYears = useMemo(() => getAvailableStartYears(series), [series]);
  const [initialSaved] = useState(() => loadSavedGridSearch());
  const [rankingPriority, setRankingPriority] = useState<OptimizerPriorityMetric[]>(
    () => initialSaved?.rankingPriority ?? [...DEFAULT_OPTIMIZER_PRIORITY],
  );
  const [draggedPriority, setDraggedPriority] =
    useState<OptimizerPriorityMetric | null>(null);
  const [comboFilter, setComboFilter] = useState<'all' | StrategyCombinationKey>('all');
  const [indexScope, setIndexScope] = useState<GridIndexScope>(
    () =>
      initialSaved?.indexScope ??
      resolveDefaultIndexScope(params.nasdaqEquityPct),
  );
  const [evaluationScope, setEvaluationScope] =
    useState<OptimizerEvaluationScope>(
      () => initialSaved?.evaluationScope ?? 'single_year',
    );
  const [allYearsStartYear, setAllYearsStartYear] = useState<number>(() => {
    if (initialSaved?.evaluationScope === 'all_years') {
      const initMin =
        (initialSaved.indexScope ?? 'both') === 'sp500' ? 1928 : 1971;
      return Math.max(initMin, initialSaved.year);
    }
    return resolveDefaultIndexScope(params.nasdaqEquityPct) === 'sp500'
      ? 1928
      : 1971;
  });
  const [selectedYear, setSelectedYear] = useState<number>(() => {
    if (initialSaved && availableYears.includes(initialSaved.year)) {
      return initialSaved.year;
    }
    return resolveInitialYear(selectedStartYm, availableYears);
  });

  type GridRunState = {
    status: 'idle' | 'running' | 'stopped' | 'done';
    year: number;
    indexScope: GridIndexScope;
    evaluationScope: OptimizerEvaluationScope;
    rankingPriority: OptimizerPriorityMetric[];
    evaluated: number;
    total: number;
    survivedCount: number;
    elapsedMs: number;
    survivingTop: YearStrategyResult[];
    survivingByCombo: Record<string, YearStrategyResult[]>;
    survivedCountByCombo: Record<string, number>;
    depletedTop: YearStrategyResult[];
    runParams: SimulationParams | null;
    savedAt: string;
  };

  const [gridState, setGridState] = useState<GridRunState>(() =>
    initialSaved
      ? {
          status: initialSaved.status,
          year: initialSaved.year,
          indexScope: initialSaved.indexScope ?? 'both',
          evaluationScope: initialSaved.evaluationScope ?? 'single_year',
          rankingPriority:
            initialSaved.rankingPriority ?? [...DEFAULT_OPTIMIZER_PRIORITY],
          evaluated: initialSaved.evaluated,
          total: initialSaved.total,
          survivedCount: initialSaved.survivedCount,
          elapsedMs: initialSaved.elapsedMs,
          survivingTop: initialSaved.survivingTop.slice(0, TOP_PER_COMBINATION_LIMIT),
          survivingByCombo: initialSaved.survivingByCombo ?? {},
          survivedCountByCombo: initialSaved.survivedCountByCombo ?? {},
          depletedTop: initialSaved.depletedTop,
          runParams: initialSaved.runParams,
          savedAt: initialSaved.savedAt,
        }
      : {
          status: 'idle',
          year: selectedYear,
          indexScope: resolveDefaultIndexScope(params.nasdaqEquityPct),
          evaluationScope: 'single_year',
          rankingPriority: [...DEFAULT_OPTIMIZER_PRIORITY],
          evaluated: 0,
          total: 0,
          survivedCount: 0,
          elapsedMs: 0,
          survivingTop: [],
          survivingByCombo: {},
          survivedCountByCombo: {},
          depletedTop: [],
          runParams: null,
          savedAt: '',
        },
  );

  useEffect(() => {
    if (!open) return;
    if (gridState.status === 'idle') {
      setSelectedYear(resolveInitialYear(selectedStartYm, availableYears));
      setIndexScope(resolveDefaultIndexScope(params.nasdaqEquityPct));
    }
  }, [open, selectedStartYm, availableYears, params.nasdaqEquityPct, gridState.status]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && gridState.status !== 'running') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose, gridState.status]);

  const scopedParams = useMemo<SimulationParams>(() => {
    if (indexScope === 'sp500') {
      return { ...params, nasdaqEquityPct: 0, athTriggerIndex: 'sp500' };
    }
    if (indexScope === 'nasdaq') {
      return { ...params, nasdaqEquityPct: 1, athTriggerIndex: 'nasdaq' };
    }
    return params;
  }, [params, indexScope]);

  const minAllYearsStart = indexScope === 'sp500' ? 1928 : 1971;
  const effectiveAllYearsStart = Math.max(minAllYearsStart, allYearsStartYear);
  const allYearsAvailableStarts = useMemo(
    () => availableYears.filter((yr) => yr >= minAllYearsStart),
    [availableYears, minAllYearsStart],
  );
  const effectiveGridYear =
    evaluationScope === 'all_years' ? effectiveAllYearsStart : selectedYear;

  const handleSelectIndexScope = (nextScope: GridIndexScope) => {
    const prevMin = indexScope === 'sp500' ? 1928 : 1971;
    const nextMin = nextScope === 'sp500' ? 1928 : 1971;
    if (allYearsStartYear < nextMin || allYearsStartYear === prevMin) {
      setAllYearsStartYear(nextMin);
    }
    setIndexScope(nextScope);
  };

  const allYearsIndices = useMemo(() => {
    if (!open || evaluationScope !== 'all_years') return [];
    return params.includePartialHorizon
      ? getAllStartIndices(series, effectiveAllYearsStart)
      : getCompleteStartIndices(series, params.horizonYears, effectiveAllYearsStart);
  }, [
    open,
    evaluationScope,
    series,
    effectiveAllYearsStart,
    params.includePartialHorizon,
    params.horizonYears,
  ]);

  const baselineSummary = useMemo(() => {
    if (!open) return null;
    if (evaluationScope === 'all_years') {
      return evaluateStrategiesAcrossAllYears(
        series,
        scopedParams,
        indexScope,
        dailySeries,
        nasdaqLookup,
        rankingPriority,
        effectiveAllYearsStart,
      );
    }
    return evaluateStrategiesForYear(
      series,
      selectedYear,
      scopedParams,
      dailySeries,
      nasdaqLookup,
      rankingPriority,
    );
  }, [
    open,
    evaluationScope,
    series,
    selectedYear,
    scopedParams,
    indexScope,
    dailySeries,
    nasdaqLookup,
    rankingPriority,
    effectiveAllYearsStart,
  ]);

  const gridEntries = useMemo(() => {
    if (!open) return [];
    return buildDeploymentGridEntries(params, effectiveGridYear, indexScope);
  }, [open, params, effectiveGridYear, indexScope]);

  const abortRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  const stopGridSearch = useCallback(() => {
    abortRef.current = true;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    optimizerPoolRef.current?.cancel();
    setGridState((prev) => {
      if (prev.status !== 'running') return prev;
      const savedAt = new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
      const next: GridRunState = { ...prev, status: 'stopped', savedAt };
      if (next.evaluated > 0 && next.runParams) {
        saveGridSearch({
          year: next.year,
          indexScope: next.indexScope,
          evaluationScope: next.evaluationScope,
          rankingPriority: next.rankingPriority,
          status: 'stopped',
          evaluated: next.evaluated,
          total: next.total,
          survivedCount: next.survivedCount,
          elapsedMs: next.elapsedMs,
          survivingTop: next.survivingTop,
          survivingByCombo: next.survivingByCombo,
          survivedCountByCombo: next.survivedCountByCombo,
          depletedTop: next.depletedTop,
          runParams: next.runParams,
          savedAt,
        });
      }
      return next;
    });
  }, []);

  const resetToBaseline = useCallback(() => {
    abortRef.current = true;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    optimizerPoolRef.current?.cancel();
    clearSavedGridSearch();
    setGridState({
      status: 'idle',
      year: effectiveGridYear,
      indexScope,
      evaluationScope,
      rankingPriority,
      evaluated: 0,
      total: 0,
      survivedCount: 0,
      elapsedMs: 0,
      survivingTop: [],
      survivingByCombo: {},
      survivedCountByCombo: {},
      depletedTop: [],
      runParams: null,
      savedAt: '',
    });
  }, [effectiveGridYear, indexScope, evaluationScope, rankingPriority]);

  const reorderPriority = useCallback(
    (fromIdx: number, toIdx: number) => {
      if (
        toIdx < 0 ||
        toIdx >= rankingPriority.length ||
        fromIdx === toIdx
      ) {
        return;
      }
      const next = [...rankingPriority];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      setRankingPriority(next);
      resetToBaseline();
    },
    [rankingPriority, resetToBaseline],
  );

  const prevTightThresholdRef = useRef(params.tightThresholdPct);
  const prevIncludePartialRef = useRef(params.includePartialHorizon);
  const prevAfterTaxRef = useRef(params.endingWealthAfterTax);
  useEffect(() => {
    if (
      params.tightThresholdPct !== prevTightThresholdRef.current ||
      params.includePartialHorizon !== prevIncludePartialRef.current ||
      params.endingWealthAfterTax !== prevAfterTaxRef.current
    ) {
      prevTightThresholdRef.current = params.tightThresholdPct;
      prevIncludePartialRef.current = params.includePartialHorizon;
      prevAfterTaxRef.current = params.endingWealthAfterTax;
      resetToBaseline();
    } else if (
      gridState.status !== 'idle' &&
      gridState.runParams &&
      (gridState.runParams.tightThresholdPct !== params.tightThresholdPct ||
        !!gridState.runParams.includePartialHorizon !== params.includePartialHorizon ||
        !!gridState.runParams.endingWealthAfterTax !== params.endingWealthAfterTax)
    ) {
      resetToBaseline();
    }
  }, [
    params.tightThresholdPct,
    params.includePartialHorizon,
    params.endingWealthAfterTax,
    gridState.status,
    gridState.runParams,
    resetToBaseline,
  ]);

  // If the user closes the modal or switches year/scope/evaluationScope while running, pause & save progress
  useEffect(() => {
    const scopeMismatch =
      evaluationScope !== gridState.evaluationScope ||
      indexScope !== gridState.indexScope ||
      effectiveGridYear !== gridState.year;
    if ((!open || scopeMismatch) && gridState.status === 'running') {
      stopGridSearch();
    }
  }, [
    open,
    effectiveGridYear,
    indexScope,
    evaluationScope,
    gridState.year,
    gridState.indexScope,
    gridState.evaluationScope,
    gridState.status,
    stopGridSearch,
  ]);

  useEffect(() => {
    return () => {
      abortRef.current = true;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      optimizerPoolRef.current?.dispose();
      optimizerPoolRef.current = null;
      initedDatasetsRef.current = null;
    };
  }, []);

  const runGridSearchLoop = ({
    entries,
    runYear,
    runScope,
    runEvalScope,
    runPriority,
    runParamsSnapshot,
    startIdx,
    initialSurvivedCount,
    initialSurvivingTop,
    initialSurvivingByCombo,
    initialSurvivedCountByCombo,
    initialDepletedTop,
    initialElapsedMs,
  }: {
    entries: GridSearchEntry[];
    runYear: number;
    runScope: GridIndexScope;
    runEvalScope: OptimizerEvaluationScope;
    runPriority: OptimizerPriorityMetric[];
    runParamsSnapshot: SimulationParams;
    startIdx: number;
    initialSurvivedCount: number;
    initialSurvivingTop: YearStrategyResult[];
    initialSurvivingByCombo: Record<string, YearStrategyResult[]>;
    initialSurvivedCountByCombo: Record<string, number>;
    initialDepletedTop: YearStrategyResult[];
    initialElapsedMs: number;
  }) => {
    if (entries.length === 0 || startIdx >= entries.length) return;
    const minYear = runScope === 'sp500' ? 1928 : 1971;
    const startIndicesForAll =
      runEvalScope === 'all_years'
        ? runParamsSnapshot.includePartialHorizon
          ? getAllStartIndices(series, Math.max(minYear, runYear))
          : getCompleteStartIndices(
              series,
              runParamsSnapshot.horizonYears,
              Math.max(minYear, runYear),
            )
        : [];
    if (runEvalScope === 'all_years' && startIndicesForAll.length === 0) return;

    abortRef.current = false;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    optimizerPoolRef.current?.cancel();

    const total = entries.length;
    const startTime = performance.now();
    let idx = startIdx;
    let survivedCount = initialSurvivedCount;
    const survivingByCombo: Record<string, YearStrategyResult[]> = {};
    for (const [k, list] of Object.entries(initialSurvivingByCombo)) {
      survivingByCombo[k] = [...list];
    }
    const survivedCountByCombo: Record<string, number> = {
      ...initialSurvivedCountByCombo,
    };
    const computeOverallTop = (): YearStrategyResult[] =>
      Object.values(survivingByCombo)
        .flat()
        .sort((a, b) =>
          sortSurvivingResults(a, b, runPriority, runParamsSnapshot.endingWealthAfterTax),
        )
        .slice(0, TOP_PER_COMBINATION_LIMIT);

    let survivingTop: YearStrategyResult[] =
      Object.keys(survivingByCombo).length > 0
        ? computeOverallTop()
        : [...initialSurvivingTop].slice(0, TOP_PER_COMBINATION_LIMIT);
    const depletedTop: YearStrategyResult[] = [...initialDepletedTop];
    let lastUiUpdate = 0;
    let lastSaveTime = performance.now();

    const cloneByCombo = (): Record<string, YearStrategyResult[]> => {
      const copy: Record<string, YearStrategyResult[]> = {};
      for (const [k, list] of Object.entries(survivingByCombo)) {
        copy[k] = [...list];
      }
      return copy;
    };

    setGridState({
      status: 'running',
      year: runYear,
      indexScope: runScope,
      evaluationScope: runEvalScope,
      rankingPriority: runPriority,
      evaluated: idx,
      total,
      survivedCount,
      elapsedMs: initialElapsedMs,
      survivingTop: [...survivingTop],
      survivingByCombo: cloneByCombo(),
      survivedCountByCombo: { ...survivedCountByCombo },
      depletedTop: [...depletedTop],
      runParams: runParamsSnapshot,
      savedAt: '',
    });

    const recordResult = (res: YearStrategyResult): boolean => {
      let foundNewBest = false;
      idx += 1;
      if (res.survived) {
        survivedCount += 1;
        const comboKey = getStrategyCombinationKey(
          res.deploymentStrategy,
          res.marketTimingStrategy,
        );
        survivedCountByCombo[comboKey] =
          (survivedCountByCombo[comboKey] ?? 0) + 1;
        const comboList = survivingByCombo[comboKey] ?? [];
        if (!comboList.some((item) => item.id === res.id)) {
          const prevBestId = survivingTop[0]?.id;
          comboList.push(res);
          comboList.sort((a, b) =>
            sortSurvivingResults(a, b, runPriority, runParamsSnapshot.endingWealthAfterTax),
          );
          if (comboList.length > TOP_PER_COMBINATION_LIMIT) {
            comboList.length = TOP_PER_COMBINATION_LIMIT;
          }
          survivingByCombo[comboKey] = comboList;
          survivingTop = computeOverallTop();
          if (survivingTop[0]?.id !== prevBestId) {
            foundNewBest = true;
          }
        }
      } else if (!depletedTop.some((item) => item.id === res.id)) {
        depletedTop.push(res);
        depletedTop.sort(sortDepletedResults);
        if (depletedTop.length > 10) {
          depletedTop.length = 10;
        }
      }
      return foundNewBest;
    };

    const commitProgress = (finished: boolean, foundNewBest: boolean) => {
      const now = performance.now();
      const shouldCheckpoint = !finished && now - lastSaveTime >= 2000;
      if (finished || foundNewBest || shouldCheckpoint || now - lastUiUpdate >= 100) {
        lastUiUpdate = now;
        const elapsedMs = initialElapsedMs + (now - startTime);
        const savedAt =
          finished || shouldCheckpoint
            ? new Date().toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit',
              })
            : '';
        const snapSurviving = [...survivingTop];
        const snapByCombo = cloneByCombo();
        const snapCounts = { ...survivedCountByCombo };
        const snapDepleted = [...depletedTop];

        setGridState({
          status: finished ? 'done' : 'running',
          year: runYear,
          indexScope: runScope,
          evaluationScope: runEvalScope,
          rankingPriority: runPriority,
          evaluated: idx,
          total,
          survivedCount,
          elapsedMs,
          survivingTop: snapSurviving,
          survivingByCombo: snapByCombo,
          survivedCountByCombo: snapCounts,
          depletedTop: snapDepleted,
          runParams: runParamsSnapshot,
          savedAt,
        });

        if (finished || shouldCheckpoint) {
          lastSaveTime = now;
          saveGridSearch({
            year: runYear,
            indexScope: runScope,
            evaluationScope: runEvalScope,
            rankingPriority: runPriority,
            status: finished ? 'done' : 'stopped',
            evaluated: idx,
            total,
            survivedCount,
            elapsedMs,
            survivingTop: snapSurviving,
            survivingByCombo: snapByCombo,
            survivedCountByCombo: snapCounts,
            depletedTop: snapDepleted,
            runParams: runParamsSnapshot,
            savedAt,
          });
        }
      }
    };

    if (typeof Worker !== 'undefined') {
      if (!optimizerPoolRef.current) {
        optimizerPoolRef.current = new OptimizerWorkerPool();
      }
      const inited = initedDatasetsRef.current;
      if (
        !inited ||
        inited.series !== series ||
        inited.dailySeries !== dailySeries ||
        inited.nasdaqSeries !== nasdaqSeries ||
        inited.nasdaqDailySeries !== nasdaqDailySeries
      ) {
        optimizerPoolRef.current.initDatasets({
          series,
          dailySeries,
          nasdaqSeries,
          nasdaqDailySeries,
        });
        initedDatasetsRef.current = {
          series,
          dailySeries,
          nasdaqSeries,
          nasdaqDailySeries,
        };
      }

      optimizerPoolRef.current.run({
        entries: entries.slice(startIdx),
        params: runParamsSnapshot,
        evaluationScope: runEvalScope,
        year: runYear,
        startIndicesForAll,
        onBatch: (batchResults) => {
          if (abortRef.current) return;
          let foundNewBest = false;
          for (const res of batchResults) {
            if (recordResult(res)) {
              foundNewBest = true;
            }
          }
          commitProgress(idx >= total, foundNewBest);
        },
        onComplete: () => {
          if (abortRef.current) return;
          commitProgress(true, false);
        },
        onError: () => {
          if (abortRef.current) return;
          stopGridSearch();
        },
      });
      return;
    }

    const stepChunk = () => {
      if (abortRef.current) return;
      const chunkStart = performance.now();
      let foundNewBest = false;

      while (idx < total && performance.now() - chunkStart < 25) {
        const res =
          runEvalScope === 'all_years'
            ? evaluateGridEntryAllYears(
                series,
                runParamsSnapshot,
                entries[idx],
                startIndicesForAll,
                dailySeries,
                nasdaqLookup,
              )
            : evaluateGridEntry(
                series,
                runYear,
                runParamsSnapshot,
                entries[idx],
                dailySeries,
                nasdaqLookup,
              );
        if (recordResult(res)) {
          foundNewBest = true;
        }
      }

      const finished = idx >= total;
      commitProgress(finished, foundNewBest);

      if (!finished && !abortRef.current) {
        timerRef.current = window.setTimeout(stepChunk, 0);
      } else {
        timerRef.current = null;
      }
    };

    timerRef.current = window.setTimeout(stepChunk, 0);
  };

  const startGridSearch = () => {
    const runParamsSnapshot: SimulationParams = {
      ...scopedParams,
      withdrawalOrder: [...scopedParams.withdrawalOrder],
    };
    const entries = buildDeploymentGridEntries(
      runParamsSnapshot,
      effectiveGridYear,
      indexScope,
    );
    runGridSearchLoop({
      entries,
      runYear: effectiveGridYear,
      runScope: indexScope,
      runEvalScope: evaluationScope,
      runPriority: [...rankingPriority],
      runParamsSnapshot,
      startIdx: 0,
      initialSurvivedCount: 0,
      initialSurvivingTop: [],
      initialSurvivingByCombo: {},
      initialSurvivedCountByCombo: {},
      initialDepletedTop: [],
      initialElapsedMs: 0,
    });
  };

  const resumeGridSearch = () => {
    if (gridState.status !== 'stopped' || !gridState.runParams) return;
    const runParamsSnapshot: SimulationParams = {
      ...gridState.runParams,
      withdrawalOrder: [...gridState.runParams.withdrawalOrder],
    };
    const entries = buildDeploymentGridEntries(
      runParamsSnapshot,
      gridState.year,
      gridState.indexScope,
    );
    if (gridState.evaluated >= entries.length) return;
    runGridSearchLoop({
      entries,
      runYear: gridState.year,
      runScope: gridState.indexScope,
      runEvalScope: gridState.evaluationScope,
      runPriority: [...gridState.rankingPriority],
      runParamsSnapshot,
      startIdx: gridState.evaluated,
      initialSurvivedCount: gridState.survivedCount,
      initialSurvivingTop: gridState.survivingTop,
      initialSurvivingByCombo: gridState.survivingByCombo,
      initialSurvivedCountByCombo: gridState.survivedCountByCombo,
      initialDepletedTop: gridState.depletedTop,
      initialElapsedMs: gridState.elapsedMs,
    });
  };

  if (!open || !baselineSummary) return null;

  const isRunning = gridState.status === 'running';
  const isGridActive =
    gridState.status !== 'idle' &&
    gridState.evaluationScope === evaluationScope &&
    gridState.year === effectiveGridYear &&
    gridState.indexScope === indexScope &&
    gridState.rankingPriority.join(',') === rankingPriority.join(',');
  const canResume =
    isGridActive &&
    gridState.status === 'stopped' &&
    gridState.runParams !== null &&
    gridState.evaluated < gridState.total;
  const summary = isGridActive
    ? {
        ...baselineSummary,
        totalCount: gridState.evaluated,
        survivedCount: gridState.survivedCount,
        bestStrategy: gridState.survivingTop[0] ?? null,
        surviving: gridState.survivingTop,
        depleted: gridState.depletedTop,
      }
    : baselineSummary;

  const activeSurvivingByCombo: Record<string, YearStrategyResult[]> = isGridActive
    ? gridState.survivingByCombo
    : (() => {
        const grouped: Record<string, YearStrategyResult[]> = {};
        for (const r of baselineSummary.surviving) {
          const key = getStrategyCombinationKey(
            r.deploymentStrategy,
            r.marketTimingStrategy,
          );
          grouped[key] = [...(grouped[key] ?? []), r];
        }
        return grouped;
      })();

  const activeSurvivedCountByCombo: Record<string, number> = isGridActive
    ? gridState.survivedCountByCombo
    : Object.fromEntries(
        Object.entries(activeSurvivingByCombo).map(([k, rows]) => [k, rows.length]),
      );

  const rankedSurviving = rankFilteredSurvivingResults(
    activeSurvivingByCombo,
    activeSurvivedCountByCombo,
    comboFilter,
    rankingPriority,
    params.endingWealthAfterTax,
  );
  const sortedComboOptions = getSortedCombinationFilterOptions(
    activeSurvivingByCombo,
    activeSurvivedCountByCombo,
    rankingPriority,
    params.endingWealthAfterTax,
  );
  const selectedComboLabel =
    comboFilter === 'all'
      ? null
      : STRATEGY_COMBINATION_OPTIONS.find((opt) => opt.key === comboFilter)?.label ?? null;

  const yearIndex = availableYears.indexOf(selectedYear);
  const canGoPrev = yearIndex > 0;
  const canGoNext = yearIndex >= 0 && yearIndex < availableYears.length - 1;
  const quickPickYears = CRISIS_YEARS.filter((y) => availableYears.includes(y));

  const formatEndingWealth = (r: YearStrategyResult) =>
    formatCad(
      params.endingWealthAfterTax
        ? realMode
          ? (r.endingAfterTaxReal ?? r.endingTotalReal)
          : (r.endingAfterTaxNominal ?? r.endingTotalNominal)
        : realMode
          ? r.endingTotalReal
          : r.endingTotalNominal,
      true,
    );

  const formatMilestoneLine = (r: YearStrategyResult) => {
    const w5 = realMode ? r.wealthAt5YrReal : r.wealthAt5YrNominal;
    const w10 = realMode ? r.wealthAt10YrReal : r.wealthAt10YrNominal;
    const fmt = (v: number | null | undefined) =>
      v === null || v === undefined ? '—' : formatCad(v, true);
    return `5y ${fmt(w5)} · 10y ${fmt(w10)}`;
  };

  const applyPatch = (r: YearStrategyResult): Partial<SimulationParams> => {
    if (r.paramsPatch) {
      if (indexScope === 'sp500') {
        return { ...r.paramsPatch, nasdaqEquityPct: 0, athTriggerIndex: 'sp500' };
      }
      if (indexScope === 'nasdaq') {
        return { ...r.paramsPatch, nasdaqEquityPct: 1, athTriggerIndex: 'nasdaq' };
      }
      return r.paramsPatch;
    }
    return {
      deploymentStrategy: r.deploymentStrategy,
      marketTimingStrategy: r.marketTimingStrategy,
    };
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4"
      onClick={isRunning ? undefined : onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="strategy-optimizer-title"
    >
      <div
        className="w-full max-w-5xl max-h-[90vh] overflow-y-auto bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl p-6 space-y-6"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-800 pb-4">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-400">
              <Trophy className="w-5 h-5" />
            </div>
            <div>
              <h2
                id="strategy-optimizer-title"
                className="text-lg font-bold text-slate-50"
              >
                Best Strategy by Start Year
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Runs all {summary.totalCount} Deployment &amp; Market-Timing combinations for the selected start year using your current sidebar settings (withdrawal rule, reserve mode, allocation, spending, yields, and{' '}
                <strong>{params.simulationGranularity === 'daily' ? 'daily' : 'monthly'}</strong> granularity), checks survival, and ranks surviving strategies by resulting wealth.
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={isRunning}
            onClick={onClose}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-300 transition cursor-pointer disabled:cursor-not-allowed shrink-0"
            aria-label="Close best strategy by year modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Year Selector */}
        <div className="rounded-xl bg-slate-950/70 border border-slate-800 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-800/80">
            <span className="text-xs font-semibold text-slate-200">
              Evaluation Horizon
            </span>
            <div className="inline-flex rounded-lg bg-slate-900 border border-slate-700 p-0.5 text-xs shrink-0">
              {(
                [
                  { value: 'single_year', label: 'Single Start Year' },
                  { value: 'all_years', label: 'All Years' },
                ] as Array<{ value: OptimizerEvaluationScope; label: string }>
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  disabled={isRunning}
                  onClick={() => setEvaluationScope(opt.value)}
                  className={`px-2.5 py-1 rounded-md font-medium transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                    evaluationScope === opt.value
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {evaluationScope === 'single_year' ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Calendar className="w-4 h-4 text-amber-400" />
                  <span className="text-xs font-semibold text-slate-200">
                    Retirement Start Year
                  </span>
                  <div className="inline-flex items-center gap-1 ml-1">
                    <button
                      type="button"
                      disabled={isRunning || !canGoPrev}
                      onClick={() => canGoPrev && setSelectedYear(availableYears[yearIndex - 1])}
                      className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-700 text-slate-200 transition cursor-pointer disabled:cursor-not-allowed"
                      aria-label="Previous year"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                    </button>
                    <select
                      value={selectedYear}
                      disabled={isRunning}
                      onChange={(e) => setSelectedYear(Number(e.target.value))}
                      aria-label="Select start year"
                      className="rounded-lg bg-slate-900 border border-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-100 focus:outline-none focus:border-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {availableYears.map((yr) => (
                        <option key={yr} value={yr}>
                          {yr}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={isRunning || !canGoNext}
                      onClick={() => canGoNext && setSelectedYear(availableYears[yearIndex + 1])}
                      className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-700 text-slate-200 transition cursor-pointer disabled:cursor-not-allowed"
                      aria-label="Next year"
                    >
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                <div className="text-xs text-slate-300 bg-slate-900 border border-slate-800 rounded-lg px-3 py-1.5">
                  <span className="font-medium text-slate-100">{summary.eraLabel}</span>
                  <span className="text-slate-500 mx-1.5">·</span>
                  <span className="text-slate-400">
                    {summary.startYm} → {summary.endYm} ({summary.yearsSimulated} yrs)
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-slate-400 mr-1">Crisis Years:</span>
                {quickPickYears.map((yr) => (
                  <button
                    key={yr}
                    type="button"
                    disabled={isRunning}
                    onClick={() => setSelectedYear(yr)}
                    className={`px-2.5 py-1 rounded-md text-xs border transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                      selectedYear === yr
                        ? 'bg-amber-500/20 border-amber-500 text-amber-200 font-semibold'
                        : 'bg-slate-900 border-slate-800 text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    {yr}
                  </button>
                ))}
              </div>
            </>
          ) : (() => {
            const allYearsIdx = allYearsAvailableStarts.indexOf(effectiveAllYearsStart);
            const canAllPrev = allYearsIdx > 0;
            const canAllNext =
              allYearsIdx >= 0 && allYearsIdx < allYearsAvailableStarts.length - 1;
            return (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <Calendar className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span className="text-xs font-semibold text-slate-200">
                      Starting Year
                    </span>
                    <div className="inline-flex items-center gap-1 ml-1">
                      <button
                        type="button"
                        disabled={isRunning || !canAllPrev}
                        onClick={() =>
                          canAllPrev &&
                          setAllYearsStartYear(allYearsAvailableStarts[allYearsIdx - 1])
                        }
                        className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-700 text-slate-200 transition cursor-pointer disabled:cursor-not-allowed"
                        aria-label="Previous starting year"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                      </button>
                      <select
                        value={effectiveAllYearsStart}
                        disabled={isRunning}
                        onChange={(e) => setAllYearsStartYear(Number(e.target.value))}
                        aria-label="Select All Years starting year"
                        className="rounded-lg bg-slate-900 border border-slate-700 px-3 py-1.5 text-xs font-semibold text-slate-100 focus:outline-none focus:border-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        {allYearsAvailableStarts.map((yr) => (
                          <option key={yr} value={yr}>
                            {yr}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={isRunning || !canAllNext}
                        onClick={() =>
                          canAllNext &&
                          setAllYearsStartYear(allYearsAvailableStarts[allYearsIdx + 1])
                        }
                        className="p-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 disabled:opacity-40 border border-slate-700 text-slate-200 transition cursor-pointer disabled:cursor-not-allowed"
                        aria-label="Next starting year"
                      >
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <span className="text-[11px] text-slate-400">
                      (min {minAllYearsStart})
                    </span>
                  </div>

                  <div className="text-xs text-slate-300 bg-slate-900 border border-slate-800 rounded-lg px-3 py-1.5">
                    <span className="font-medium text-slate-100">{summary.eraLabel}</span>
                  </div>
                </div>
                <p className="text-[11px] text-slate-400">
                  Evaluates every start year from {effectiveAllYearsStart} through the end of available data (including partial horizons). Requires 100% survival; Ending Wealth &amp; Tight Years are averaged.
                </p>
              </div>
            );
          })()}

          {summary.isPartial && (
            <div className="flex items-center gap-2 text-xs text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
              <AlertCircle className="w-4 h-4 shrink-0 text-amber-400" />
              <span>
                <strong>Partial-Horizon Cohort:</strong> Only {summary.yearsSimulated} years of data exist from {summary.startYm} to {summary.endYm} (short of your {params.horizonYears}-year horizon).
              </span>
            </div>
          )}

          {/* Brute-Force Grid Search Bar */}
          <div className="pt-2 border-t border-slate-800/80 space-y-2.5">
            {/* 3-Way Index Scope Selector */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-200">
                  Index Scope
                </span>
                <div className="inline-flex rounded-lg bg-slate-900 border border-slate-700 p-0.5 text-xs shrink-0">
                  {(
                    [
                      { value: 'sp500', label: 'S&P' },
                      { value: 'nasdaq', label: 'NASDAQ' },
                      { value: 'both', label: 'S&P & NASDAQ' },
                    ] as Array<{ value: GridIndexScope; label: string }>
                  ).map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={isRunning}
                      onClick={() => handleSelectIndexScope(opt.value)}
                      className={`px-2.5 py-1 rounded-md font-medium transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                        indexScope === opt.value
                          ? 'bg-emerald-600 text-white'
                          : 'text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="rounded-xl bg-slate-900/80 border border-slate-800 p-2.5 text-[11px] text-slate-300 leading-relaxed flex items-start gap-2">
                <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-sky-400" />
                <div>
                  <span className="font-semibold text-sky-300">
                    Index Scope ({indexScope === 'sp500' ? 'S&P' : indexScope === 'nasdaq' ? 'NASDAQ' : 'S&P & NASDAQ'}):
                  </span>{' '}
                  {indexScope === 'sp500'
                    ? '100% S&P 500 equity holdings with S&P 500 as the ATH/Peak exit trigger (faster search).'
                    : indexScope === 'nasdaq'
                      ? '100% NASDAQ equity holdings with NASDAQ as the ATH/Peak exit trigger (NASDAQ data begins 1971-02; falls back to S&P 500 for earlier years).'
                      : 'Tests both S&P 500 and NASDAQ trigger indices across multiple S&P/NASDAQ equity split ratios (0%, 25%, 50%, 75%, 100%).'}
                </div>
              </div>
            </div>

            {/* Ranking Priority (Drag or Arrow to Reorder) */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-200">
                  Ranking Priority
                </span>
                <span className="text-[10px] text-slate-400">
                  Drag or use arrows to reorder (reordering resets saved search results)
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {rankingPriority.map((metric, idx) => {
                  const meta = PRIORITY_META[metric];
                  return (
                    <div
                      key={metric}
                      draggable={!isRunning}
                      onDragStart={() => {
                        if (isRunning) return;
                        setDraggedPriority(metric);
                      }}
                      onDragOver={(e) => {
                        if (!isRunning) e.preventDefault();
                      }}
                      onDrop={() => {
                        if (isRunning || !draggedPriority || draggedPriority === metric) return;
                        reorderPriority(
                          rankingPriority.indexOf(draggedPriority),
                          idx,
                        );
                        setDraggedPriority(null);
                      }}
                      onDragEnd={() => setDraggedPriority(null)}
                      className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition ${
                        isRunning
                          ? 'bg-slate-900 border-slate-800 opacity-50 cursor-not-allowed'
                          : draggedPriority === metric
                            ? 'bg-emerald-500/15 border-emerald-500/60 opacity-75 cursor-grab active:cursor-grabbing'
                            : 'bg-slate-900 border-slate-700 hover:border-slate-600 cursor-grab active:cursor-grabbing'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <GripVertical className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                        <span className="w-4 h-4 rounded-full bg-slate-800 text-slate-200 text-[10px] font-bold inline-flex items-center justify-center shrink-0">
                          {idx + 1}
                        </span>
                        <span className="font-medium text-slate-100 truncate">
                          {meta.label}
                        </span>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <span className="text-[10px] text-slate-400 hidden md:inline mr-1">
                          {meta.hint}
                        </span>
                        <button
                          type="button"
                          disabled={isRunning || idx === 0}
                          onClick={() => reorderPriority(idx, idx - 1)}
                          className="p-0.5 rounded text-slate-400 hover:text-slate-200 disabled:opacity-25 cursor-pointer disabled:cursor-not-allowed"
                          aria-label={`Move ${meta.label} up`}
                        >
                          <ArrowUp className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          disabled={isRunning || idx === rankingPriority.length - 1}
                          onClick={() => reorderPriority(idx, idx + 1)}
                          className="p-0.5 rounded text-slate-400 hover:text-slate-200 disabled:opacity-25 cursor-pointer disabled:cursor-not-allowed"
                          aria-label={`Move ${meta.label} down`}
                        >
                          <ArrowDown className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs text-slate-300">
                <span className="font-semibold text-violet-300">
                  Grid Search All Deployment Sliders
                </span>
                <span className="text-slate-400 ml-1.5">
                  ({gridEntries.length.toLocaleString()} combinations — starts with your current sliders first
                  {evaluationScope === 'all_years'
                    ? `; runs ${allYearsIndices.length} cohorts per combo (Stop & Resume anytime)`
                    : params.simulationGranularity === 'daily'
                      ? '; daily mode may take ~15–30s'
                      : ''}
                  )
                </span>
              </div>
              <div className="flex items-center gap-2">
                {gridState.status === 'running' ? (
                  <button
                    type="button"
                    onClick={stopGridSearch}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-semibold transition cursor-pointer"
                  >
                    <Square className="w-3.5 h-3.5 fill-current" />
                    Stop &amp; Keep Best
                  </button>
                ) : (
                  <>
                    {isGridActive && (
                      <button
                        type="button"
                        onClick={resetToBaseline}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-medium transition cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        Current Sliders Only
                      </button>
                    )}
                    {canResume && (
                      <button
                        type="button"
                        onClick={resumeGridSearch}
                        title={`Resume from combination ${(gridState.evaluated + 1).toLocaleString()} of ${gridState.total.toLocaleString()}`}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold transition cursor-pointer"
                      >
                        <Play className="w-3.5 h-3.5 fill-current" />
                        Resume
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={
                        evaluationScope === 'all_years' &&
                        allYearsIndices.length === 0
                      }
                      onClick={startGridSearch}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-500 disabled:opacity-40 text-white text-xs font-semibold transition cursor-pointer disabled:cursor-not-allowed"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      {isGridActive ? 'Re-Run Grid Search' : 'Run Grid Search'}
                    </button>
                  </>
                )}
              </div>
            </div>

            {isGridActive && (() => {
              const pct =
                gridState.total > 0
                  ? Math.round((gridState.evaluated / gridState.total) * 100)
                  : 0;
              const etaMs =
                gridState.status === 'running' &&
                gridState.evaluated > 0 &&
                gridState.elapsedMs > 200
                  ? (gridState.elapsedMs / gridState.evaluated) *
                    (gridState.total - gridState.evaluated)
                  : null;
              return (
                <div className="rounded-lg bg-slate-900/90 border border-slate-800 p-2.5 space-y-1.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="inline-flex items-center gap-2 text-slate-200 font-medium">
                      {gridState.status === 'running' && (
                        <Loader2 className="w-3.5 h-3.5 animate-spin text-violet-400" />
                      )}
                      <span>
                        {gridState.status === 'running'
                          ? `Searching… ${gridState.evaluated.toLocaleString()} / ${gridState.total.toLocaleString()} (${pct}%)`
                          : gridState.status === 'stopped'
                            ? `Stopped at ${gridState.evaluated.toLocaleString()} / ${gridState.total.toLocaleString()} (${pct}%) — showing best found so far (click Resume to continue)`
                            : `Completed ${gridState.evaluated.toLocaleString()} combinations`}
                      </span>
                    </div>
                    <span className="text-[11px] text-slate-400 tabular-nums">
                      Elapsed: {formatDuration(gridState.elapsedMs)}
                      {etaMs !== null ? ` · Est. remaining: ~${formatDuration(etaMs)}` : ''}
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full transition-all duration-150 ${
                        gridState.status === 'stopped'
                          ? 'bg-amber-500'
                          : gridState.status === 'done'
                            ? 'bg-emerald-500'
                            : 'bg-violet-500'
                      }`}
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                  {gridState.runParams && (() => {
                    const rp = gridState.runParams;
                    const rpTotal = getStartingInvestableCad(rp) + rp.cashReserveCad;
                    const settingsChanged =
                      getStartingInvestableCad(rp) !== getStartingInvestableCad(params) ||
                      rp.cashReserveCad !== params.cashReserveCad ||
                      rp.annualSpendingCad !== params.annualSpendingCad ||
                      rp.horizonYears !== params.horizonYears ||
                      rp.inflationRate !== params.inflationRate ||
                      rp.simulationGranularity !== params.simulationGranularity ||
                      rp.withdrawalStrategy !== params.withdrawalStrategy ||
                      rp.cashReserveMode !== params.cashReserveMode ||
                      rp.currentEquityPct !== params.currentEquityPct ||
                      !!rp.endingWealthAfterTax !== params.endingWealthAfterTax;
                    return (
                      <div className="pt-1 border-t border-slate-800/70 text-[11px] text-slate-400 flex flex-wrap items-center justify-between gap-1.5">
                        <span>
                          <strong className="text-slate-300">
                            Saved Run Parameters{gridState.savedAt ? ` (${gridState.savedAt})` : ''}:
                          </strong>{' '}
                          {formatCad(rpTotal, true)} wealth · {formatCad(rp.annualSpendingCad, true)}/yr · {rp.horizonYears}y ·{' '}
                          {rp.simulationGranularity} · {rp.withdrawalStrategy} ·{' '}
                          {Math.round(rp.currentEquityPct * 100)}% current eq ·{' '}
                          {gridState.evaluationScope === 'all_years'
                            ? `All Years (${gridState.year}+)`
                            : `Start ${gridState.year}`}{' '}
                          ·{' '}
                          {gridState.indexScope === 'sp500'
                            ? 'S&P only'
                            : gridState.indexScope === 'nasdaq'
                              ? 'NASDAQ only'
                              : 'S&P & NASDAQ'}{' '}
                          · {rp.province} {rp.filingStatus} · Tight &lt;
                          {Math.round(rp.tightThresholdPct * 100)}%
                        </span>
                        {settingsChanged && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-300">
                            Sidebar settings changed since this run
                          </span>
                        )}
                      </div>
                    );
                  })()}
                </div>
              );
            })()}
          </div>
        </div>

        {/* Winner / Outcome Banner */}
        {summary.bestStrategy ? (
          <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/40 p-4 space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-emerald-300">
                    <ShieldCheck className="w-4 h-4" />
                    {evaluationScope === 'all_years'
                      ? `#1 Best Strategy Across All Years (${effectiveAllYearsStart}+)`
                      : `#1 Best Strategy for ${summary.year}`}
                  </span>
                  <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-200 border border-emerald-500/30 font-medium">
                    {summary.survivedCount} / {summary.totalCount} Survived
                  </span>
                </div>
                <div className="text-base font-bold text-slate-50">
                  {summary.bestStrategy.label}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => onApplyStrategy(applyPatch(summary.bestStrategy!))}
                  className="px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-semibold transition cursor-pointer disabled:cursor-not-allowed"
                >
                  Apply Strategy
                </button>
                {evaluationScope === 'single_year' && (
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() =>
                      onApplyAndReplay(applyPatch(summary.bestStrategy!), summary.startYm)
                    }
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-40 text-white text-xs font-semibold transition cursor-pointer disabled:cursor-not-allowed"
                  >
                    <Play className="w-3.5 h-3.5" />
                    Apply &amp; Replay {summary.year}
                  </button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs">
              <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2.5">
                <div className="text-[10px] text-slate-400">
                  {evaluationScope === 'all_years' ? 'Avg Ending Wealth' : 'Ending Wealth'} ({params.endingWealthAfterTax ? 'After-Tax ' : ''}{realMode ? 'Real' : 'Nom'})
                </div>
                <div className="font-bold text-emerald-400 text-sm mt-0.5">
                  {formatEndingWealth(summary.bestStrategy)}
                </div>
                <div className="text-[10px] text-slate-400 mt-0.5">
                  {formatMilestoneLine(summary.bestStrategy)}
                </div>
              </div>
              <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2.5">
                <div className="text-[10px] text-slate-400">
                  {evaluationScope === 'all_years' ? 'Avg Tight Yrs' : 'Tight Yrs'} (&lt;{Math.round(params.tightThresholdPct * 100)}%)
                </div>
                <div className="font-bold text-amber-300 text-sm mt-0.5">
                  {(summary.bestStrategy.tightMonths / 12).toFixed(1)} yrs
                </div>
              </div>
              <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2.5">
                <div className="text-[10px] text-slate-400">
                  {evaluationScope === 'all_years' ? 'Avg Min Real Wealth' : 'Min Real Wealth'}
                </div>
                <div className="font-bold text-slate-100 text-sm mt-0.5">
                  {formatCad(summary.bestStrategy.minTotalReal, true)}
                </div>
              </div>
              <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2.5">
                <div className="text-[10px] text-slate-400">
                  {evaluationScope === 'all_years' ? 'Avg Max Portfolio DD' : 'Max Real Portfolio DD'}
                </div>
                <div className="font-bold text-amber-300 text-sm mt-0.5">
                  {formatPct(summary.bestStrategy.maxRealPortfolioDrawdown, 1)}
                </div>
              </div>
              <div className="rounded-lg bg-slate-950/70 border border-slate-800 p-2.5">
                <div className="text-[10px] text-slate-400">
                  {evaluationScope === 'all_years' ? 'Avg Longest Underwater' : 'Longest Underwater'}
                </div>
                <div className="font-bold text-slate-100 text-sm mt-0.5">
                  {(summary.bestStrategy.longestUnderwaterMonths / 12).toFixed(1)} yrs
                </div>
              </div>
            </div>
          </div>
        ) : gridState.status === 'running' && gridState.evaluated === 0 ? (
          <div className="rounded-xl bg-violet-500/10 border border-violet-500/30 p-4 flex items-center gap-3 text-xs text-violet-200">
            <Loader2 className="w-4 h-4 animate-spin text-violet-400 shrink-0" />
            <span>
              Running grid search — evaluating your current slider baseline first…
            </span>
          </div>
        ) : (
          <div className="rounded-xl bg-rose-500/10 border border-rose-500/40 p-4 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-rose-300">
                <AlertTriangle className="w-4 h-4" />
                No Strategy Survived {summary.year}
              </span>
              <span className="text-[11px] px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-200 border border-rose-500/30 font-medium">
                0 / {summary.totalCount} Survived
              </span>
            </div>
            <p className="text-xs text-rose-200/90">
              All {summary.totalCount} deployment and market-timing combinations depleted before the {params.horizonYears}-year horizon under your current spending and withdrawal settings.
              {summary.depleted[0] &&
                summary.depleted[0].depletionYear !== null &&
                ` Longest-lasting strategy (${summary.depleted[0].label}) depleted in Year ${summary.depleted[0].depletionYear}.`}
            </p>
          </div>
        )}

        {/* Surviving Strategies Ranked Table */}
        {summary.survivedCount > 0 && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
                {isGridActive
                  ? selectedComboLabel
                    ? `Top ${rankedSurviving.length} — ${selectedComboLabel} (${(activeSurvivedCountByCombo[comboFilter] ?? 0).toLocaleString()} survived)`
                    : `Top ${rankedSurviving.length} Surviving Strategies (of ${summary.survivedCount.toLocaleString()} survived / ${summary.totalCount.toLocaleString()} evaluated)`
                  : `Surviving Strategies (${rankedSurviving.length} / ${summary.totalCount})`}{' '}
                — Ranked by{' '}
                {rankingPriority
                  .map((m) =>
                    m === 'wealth'
                      ? `Resulting Wealth (${realMode ? 'Real' : 'Nominal'})`
                      : 'Minimum Tight Years',
                  )
                  .join(' → ')}
              </h3>
              <label className="inline-flex items-center gap-1.5 text-xs">
                <span className="text-[11px] text-slate-400">Filter:</span>
                <select
                  value={comboFilter}
                  disabled={isRunning}
                  onChange={(e) =>
                    setComboFilter(e.target.value as 'all' | StrategyCombinationKey)
                  }
                  aria-label="Filter surviving strategies by combination"
                  className="rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1 text-xs text-slate-100 focus:outline-none focus:border-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <option value="all">
                    All Combinations ({summary.survivedCount.toLocaleString()})
                  </option>
                  {sortedComboOptions.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.bestRank !== null
                        ? `#${opt.bestRank}${opt.isLowerBound ? '+' : ''} · `
                        : ''}
                      {opt.label} ({opt.count.toLocaleString()})
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <div className="overflow-x-auto rounded-xl border border-slate-800">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-950/80 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-3 font-medium">Rank</th>
                    <th className="py-2.5 px-3 font-medium">Strategy</th>
                    <th className="py-2.5 px-3 font-medium">Status</th>
                    <th className="py-2.5 px-3 font-medium text-right">
                      {evaluationScope === 'all_years' ? 'Avg Ending Wealth' : 'Ending Wealth'} ({params.endingWealthAfterTax ? 'After-Tax ' : ''}{realMode ? 'Real' : 'Nom'})
                    </th>
                    <th className="py-2.5 px-3 font-medium text-right">
                      {evaluationScope === 'all_years' ? 'Avg Tight Yrs' : 'Tight Yrs'} (&lt;{Math.round(params.tightThresholdPct * 100)}%)
                    </th>
                    <th className="py-2.5 px-3 font-medium text-right">
                      {evaluationScope === 'all_years' ? 'Avg Min Real Wealth' : 'Min Real Wealth'}
                    </th>
                    <th className="py-2.5 px-3 font-medium text-right">
                      {evaluationScope === 'all_years' ? 'Avg Max Portfolio DD' : 'Max Portfolio DD'}
                    </th>
                    <th className="py-2.5 px-3 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {rankedSurviving.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="py-6 px-3 text-center text-slate-400">
                        No surviving parameter sets for {selectedComboLabel ?? 'this filter'}.
                      </td>
                    </tr>
                  ) : (
                    rankedSurviving.map(({ row, overallRank, isLowerBound }) => (
                      <tr key={row.id} className="hover:bg-slate-800/40 transition">
                        <td
                          className="py-2.5 px-3 font-bold text-slate-300 tabular-nums"
                          title={
                            isLowerBound
                              ? 'At least this overall rank (another combination has >10 surviving strategies ahead of this row)'
                              : undefined
                          }
                        >
                          #{overallRank}
                          {isLowerBound ? '+' : ''}
                        </td>
                        <td className="py-2.5 px-3">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-slate-100">{row.label}</span>
                            {overallRank === 1 && !isLowerBound && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 font-semibold">
                                #1 Best
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-2.5 px-3">
                          <span className="text-[11px] font-semibold text-emerald-400">
                            {row.cohortCount !== undefined
                              ? `${row.survivalCount}/${row.cohortCount} (100%)`
                              : 'Survived'}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right tabular-nums font-semibold text-slate-100">
                          <div>{formatEndingWealth(row)}</div>
                          <div className="text-[10px] font-normal text-slate-400">
                            {formatMilestoneLine(row)}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-right tabular-nums text-amber-300">
                          {(row.tightMonths / 12).toFixed(1)} yrs
                        </td>
                        <td className="py-2.5 px-3 text-right tabular-nums text-slate-300">
                          {formatCad(row.minTotalReal, true)}
                        </td>
                        <td className="py-2.5 px-3 text-right tabular-nums text-amber-300">
                          {formatPct(row.maxRealPortfolioDrawdown, 1)}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          <button
                            type="button"
                            disabled={isRunning}
                            onClick={() => onApplyStrategy(applyPatch(row))}
                            className="px-2.5 py-1 rounded-md bg-slate-800 hover:bg-emerald-600 disabled:opacity-40 text-slate-200 text-[11px] font-semibold transition cursor-pointer disabled:cursor-not-allowed"
                          >
                            Apply
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Failed / Depleted Strategies Table */}
        {summary.depleted.length > 0 && (
          <div className="space-y-2">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-rose-300/90">
              {evaluationScope === 'all_years'
                ? `Failed Strategies (${summary.depleted.length}) — <100% Survival Across All Years`
                : `Failed Strategies (${summary.depleted.length}) — Depleted Before Horizon`}
            </h3>
            <div className="overflow-x-auto rounded-xl border border-slate-800">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-950/80 text-slate-400 border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-3 font-medium">Strategy</th>
                    <th className="py-2.5 px-3 font-medium">
                      {evaluationScope === 'all_years' ? 'Survival' : 'Status'}
                    </th>
                    <th className="py-2.5 px-3 font-medium text-right">
                      {evaluationScope === 'all_years' ? 'Avg Ending Wealth' : 'Ending Wealth'} ({params.endingWealthAfterTax ? 'After-Tax ' : ''}{realMode ? 'Real' : 'Nom'})
                    </th>
                    <th className="py-2.5 px-3 font-medium text-right">
                      {evaluationScope === 'all_years' ? 'Avg Max Portfolio DD' : 'Max Portfolio DD'}
                    </th>
                    <th className="py-2.5 px-3 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {summary.depleted.map((row) => (
                    <tr key={row.id} className="hover:bg-slate-800/40 transition opacity-85">
                      <td className="py-2.5 px-3 font-medium text-slate-200">
                        {row.label}
                      </td>
                      <td className="py-2.5 px-3">
                        <span className="text-[11px] font-semibold text-rose-400">
                          {row.cohortCount !== undefined
                            ? `${row.survivalCount}/${row.cohortCount} (${formatPct(row.survivalRate ?? 0, 1)})`
                            : row.depletionYear !== null
                              ? `Depleted Yr ${row.depletionYear}`
                              : 'Depleted'}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-slate-400">
                        <div>{formatEndingWealth(row)}</div>
                        <div className="text-[10px] font-normal text-slate-500">
                          {formatMilestoneLine(row)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums text-amber-300/80">
                        {formatPct(row.maxRealPortfolioDrawdown, 1)}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <button
                          type="button"
                          disabled={isRunning}
                          onClick={() => onApplyStrategy(applyPatch(row))}
                          className="px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-300 text-[11px] font-semibold transition cursor-pointer disabled:cursor-not-allowed"
                        >
                          Apply
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
