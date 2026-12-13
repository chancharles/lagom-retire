import { useEffect, useMemo, useRef, useState } from 'react';
import {
  buildGauntletSummary,
  getGauntletCohortSlots,
  simulateCohort,
  type GauntletCohortSlot,
} from '../engine/simulator';
import type {
  CohortResult,
  DailyPoint,
  GauntletSummary,
  MonthlyPoint,
  NasdaqLookup,
  ScheduledExpenseCommand,
  SimulationParams,
} from '../engine/types';

const CHUNK_BUDGET_MS = 12;

export interface UseIncrementalGauntletOptions {
  series: MonthlyPoint[] | null;
  params: SimulationParams;
  isDebouncing: boolean;
  enabled: boolean;
  dailySeries?: DailyPoint[];
  nasdaqLookup?: NasdaqLookup;
  scheduledExpenses?: ScheduledExpenseCommand[];
}

export interface IncrementalGauntletState {
  summary: GauntletSummary | null;
  cohortSlots: GauntletCohortSlot[];
  pendingStartYms: ReadonlySet<string>;
  isComputing: boolean;
}

interface CompletedInputs {
  series: MonthlyPoint[];
  params: SimulationParams;
  dailySeries?: DailyPoint[];
  nasdaqLookup?: NasdaqLookup;
  scheduledExpenses?: ScheduledExpenseCommand[];
}

function inputsMatch(
  a: CompletedInputs | null,
  b: CompletedInputs,
): boolean {
  return (
    a !== null &&
    a.series === b.series &&
    a.params === b.params &&
    a.dailySeries === b.dailySeries &&
    a.nasdaqLookup === b.nasdaqLookup &&
    a.scheduledExpenses === b.scheduledExpenses
  );
}

/**
 * Computes Historical Gauntlet cohorts in short time-sliced chunks so the UI
 * stays responsive and each year tile can show its own spinner while updating.
 */
export function useIncrementalGauntlet({
  series,
  params,
  isDebouncing,
  enabled,
  dailySeries,
  nasdaqLookup,
  scheduledExpenses,
}: UseIncrementalGauntletOptions): IncrementalGauntletState {
  const cohortSlots = useMemo(
    () => (series ? getGauntletCohortSlots(series, params.horizonYears) : []),
    [series, params.horizonYears],
  );

  const resultsMapRef = useRef<Map<string, CohortResult>>(new Map());
  const [resultsByYm, setResultsByYm] = useState<Map<string, CohortResult>>(
    () => new Map(),
  );
  const [pendingStartYms, setPendingStartYms] = useState<Set<string>>(
    () => new Set(),
  );
  const completedInputsRef = useRef<CompletedInputs | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    const clearScheduledTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    if (!series || !enabled || isDebouncing) {
      clearScheduledTimer();
      return clearScheduledTimer;
    }

    const currentInputs: CompletedInputs = {
      series,
      params,
      dailySeries,
      nasdaqLookup,
      scheduledExpenses,
    };

    if (inputsMatch(completedInputsRef.current, currentInputs)) {
      return clearScheduledTimer;
    }

    let cancelled = false;
    const queue = [...cohortSlots];
    const pending = new Set(queue.map((slot) => slot.startYm));
    setPendingStartYms(new Set(pending));

    if (queue.length === 0) {
      completedInputsRef.current = currentInputs;
      return clearScheduledTimer;
    }

    let queueIdx = 0;

    const stepChunk = () => {
      if (cancelled) return;
      timerRef.current = null;

      const chunkStart = performance.now();
      while (queueIdx < queue.length) {
        const slot = queue[queueIdx];
        queueIdx += 1;

        const result = simulateCohort(series, slot.seriesIndex, params, dailySeries, {
          nasdaqLookup,
          scheduledExpenses,
        });
        resultsMapRef.current.set(slot.startYm, result);
        pending.delete(slot.startYm);

        if (performance.now() - chunkStart >= CHUNK_BUDGET_MS) {
          break;
        }
      }

      if (cancelled) return;

      setResultsByYm(new Map(resultsMapRef.current));
      setPendingStartYms(new Set(pending));

      if (queueIdx < queue.length) {
        timerRef.current = window.setTimeout(stepChunk, 0);
      } else {
        completedInputsRef.current = currentInputs;
      }
    };

    timerRef.current = window.setTimeout(stepChunk, 0);

    return () => {
      cancelled = true;
      clearScheduledTimer();
    };
  }, [
    series,
    params,
    isDebouncing,
    enabled,
    dailySeries,
    nasdaqLookup,
    scheduledExpenses,
    cohortSlots,
  ]);

  const effectivePendingStartYms = useMemo<ReadonlySet<string>>(() => {
    if (isDebouncing) {
      return new Set(cohortSlots.map((slot) => slot.startYm));
    }
    return pendingStartYms;
  }, [isDebouncing, cohortSlots, pendingStartYms]);

  const summary = useMemo<GauntletSummary | null>(() => {
    if (!series) return null;
    const completeCohorts: CohortResult[] = [];
    const partialCohorts: CohortResult[] = [];

    for (const slot of cohortSlots) {
      const cohort = resultsByYm.get(slot.startYm);
      if (!cohort) continue;
      if (slot.isPartial && !params.includePartialHorizon) {
        partialCohorts.push(cohort);
      } else {
        completeCohorts.push(cohort);
      }
    }

    return buildGauntletSummary(completeCohorts, partialCohorts);
  }, [series, cohortSlots, resultsByYm, params.includePartialHorizon]);

  return {
    summary,
    cohortSlots,
    pendingStartYms: effectivePendingStartYms,
    isComputing: effectivePendingStartYms.size > 0,
  };
}
