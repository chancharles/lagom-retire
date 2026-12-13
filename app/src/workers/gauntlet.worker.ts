import { simulateCohort, type GauntletCohortSlot } from '../engine/simulator';
import { buildNasdaqLookup } from '../engine/sp500';
import type {
  CohortResult,
  DailyPoint,
  MonthlyPoint,
  NasdaqLookup,
  ScheduledExpenseCommand,
  SimulationParams,
} from '../engine/types';

export type GauntletWorkerRequest =
  | {
      type: 'init';
      series: MonthlyPoint[];
      dailySeries?: DailyPoint[];
      nasdaqSeries?: MonthlyPoint[];
      nasdaqDailySeries?: DailyPoint[];
    }
  | {
      type: 'run_batch';
      runId: number;
      slots: GauntletCohortSlot[];
      params: SimulationParams;
      scheduledExpenses?: ScheduledExpenseCommand[];
    };

export type GauntletWorkerResponse =
  | {
      type: 'batch_result';
      runId: number;
      results: Array<{ startYm: string; result: CohortResult }>;
    }
  | {
      type: 'error';
      runId: number;
      message: string;
    };

let cachedSeries: MonthlyPoint[] | null = null;
let cachedDailySeries: DailyPoint[] | undefined;
let cachedNasdaqLookup: NasdaqLookup | undefined;

self.onmessage = (event: MessageEvent<GauntletWorkerRequest>) => {
  const msg = event.data;

  if (msg.type === 'init') {
    cachedSeries = msg.series;
    cachedDailySeries = msg.dailySeries;
    cachedNasdaqLookup = buildNasdaqLookup(
      msg.nasdaqSeries ?? null,
      msg.nasdaqDailySeries ?? null,
    );
    return;
  }

  if (msg.type === 'run_batch') {
    if (!cachedSeries) {
      const err: GauntletWorkerResponse = {
        type: 'error',
        runId: msg.runId,
        message: 'Worker datasets not initialized before run_batch',
      };
      self.postMessage(err);
      return;
    }

    try {
      const results: Array<{ startYm: string; result: CohortResult }> = [];
      for (const slot of msg.slots) {
        const result = simulateCohort(
          cachedSeries,
          slot.seriesIndex,
          msg.params,
          cachedDailySeries,
          {
            nasdaqLookup: cachedNasdaqLookup,
            scheduledExpenses: msg.scheduledExpenses,
          },
        );
        results.push({ startYm: slot.startYm, result });
      }
      const response: GauntletWorkerResponse = {
        type: 'batch_result',
        runId: msg.runId,
        results,
      };
      self.postMessage(response);
    } catch (error) {
      const err: GauntletWorkerResponse = {
        type: 'error',
        runId: msg.runId,
        message: error instanceof Error ? error.message : String(error),
      };
      self.postMessage(err);
    }
  }
};
