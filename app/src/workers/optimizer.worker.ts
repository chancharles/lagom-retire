import {
  evaluateGridEntryForYears,
  type GridSearchEntry,
} from '../engine/simulator';
import { buildNasdaqLookup } from '../engine/sp500';
import type {
  DailyPoint,
  MonthlyPoint,
  NasdaqLookup,
  SimulationParams,
  YearStrategyResult,
} from '../engine/types';

export type OptimizerWorkerRequest =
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
      entries: GridSearchEntry[];
      params: SimulationParams;
      startIndices: number[];
    };

export type OptimizerWorkerResponse =
  | {
      type: 'batch_result';
      runId: number;
      results: YearStrategyResult[];
    }
  | {
      type: 'error';
      runId: number;
      message: string;
    };

let cachedSeries: MonthlyPoint[] | null = null;
let cachedDailySeries: DailyPoint[] | undefined;
let cachedNasdaqLookup: NasdaqLookup | undefined;

self.onmessage = (event: MessageEvent<OptimizerWorkerRequest>) => {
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
      const err: OptimizerWorkerResponse = {
        type: 'error',
        runId: msg.runId,
        message: 'Optimizer worker datasets not initialized before run_batch',
      };
      self.postMessage(err);
      return;
    }

    try {
      const results: YearStrategyResult[] = [];
      for (const entry of msg.entries) {
        const res = evaluateGridEntryForYears(
          cachedSeries,
          msg.params,
          entry,
          msg.startIndices,
          cachedDailySeries,
          cachedNasdaqLookup,
        );
        results.push(res);
      }
      const response: OptimizerWorkerResponse = {
        type: 'batch_result',
        runId: msg.runId,
        results,
      };
      self.postMessage(response);
    } catch (error) {
      const err: OptimizerWorkerResponse = {
        type: 'error',
        runId: msg.runId,
        message: error instanceof Error ? error.message : String(error),
      };
      self.postMessage(err);
    }
  }
};
