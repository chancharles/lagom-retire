import { useEffect } from 'react';
import { BookOpen, CheckCircle2, Shield, Sparkles, X } from 'lucide-react';
import { RangeSlider } from './RangeSlider';
import {
  CASH_RESERVE_MODE_DOCS,
  DEPLOYMENT_STRATEGY_DOCS,
  MARKET_TIMING_STRATEGY_DOCS,
  REBALANCE_MODE_DOCS,
  WITHDRAWAL_STRATEGY_DOCS,
} from '../engine/strategyDocs';
import type {
  CashReserveMode,
  DeploymentStrategy,
  MarketTimingStrategy,
  RebalanceMode,
  SimulationParams,
  WithdrawalStrategy,
} from '../engine/types';

interface StrategyGuideModalProps {
  open: boolean;
  onClose: () => void;
  params: SimulationParams;
  onChangeParams: (next: SimulationParams) => void;
}

const REBALANCE_KEYS: RebalanceMode[] = ['annual', 'threshold', 'none'];

const DEPLOYMENT_KEYS: DeploymentStrategy[] = [
  'lump_sum',
  'all_cash',
  'dca',
  'drawdown_tranches',
];

const MARKET_TIMING_KEYS: MarketTimingStrategy[] = [
  'buy_and_hold',
  'drawdown_exit',
  'dip_buy_ath_sell',
];

const WITHDRAWAL_KEYS: WithdrawalStrategy[] = [
  'fixed',
  'cash_bucket',
  'guardrails',
  'cash_bucket_guardrails',
];

const RESERVE_KEYS: CashReserveMode[] = ['dynamic_bucket', 'spend_first'];

export function StrategyGuideModal({
  open,
  onClose,
  params,
  onChangeParams,
}: StrategyGuideModalProps) {
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 backdrop-blur-sm p-4"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-labelledby="strategy-guide-title"
    >
      <div
        className="w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden bg-slate-900 border border-slate-700 rounded-2xl shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Pinned Header */}
        <div className="shrink-0 flex items-start justify-between gap-4 border-b border-slate-800 px-6 py-4 bg-slate-900">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-xl bg-emerald-500/15 border border-emerald-500/30 text-emerald-400">
              <BookOpen className="w-5 h-5" />
            </div>
            <div>
              <h2
                id="strategy-guide-title"
                className="text-lg font-bold text-slate-50"
              >
                Withdrawal, Cash Reserve &amp; Deployment Strategy Guide
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                How each rule in the simulator handles bear markets, inflation, and your 5-year cash reserve. Click any strategy button to apply it immediately.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition cursor-pointer shrink-0"
            aria-label="Close strategy guide"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
          {/* 1. Rebalancing Rules (matches Allocation & Return Modeling in Sidebar) */}
          <section className="space-y-3">
            <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-200">
              1. Rebalancing Rules (Equities vs. Cash)
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {REBALANCE_KEYS.map((key) => {
                const doc = REBALANCE_MODE_DOCS[key];
                const isActive = params.rebalanceMode === key;
                return (
                  <div
                    key={key}
                    className={`rounded-xl border p-3.5 space-y-1.5 ${
                      isActive
                        ? 'bg-emerald-500/10 border-emerald-500/60'
                        : 'bg-slate-950/60 border-slate-800'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="text-xs font-bold text-slate-100">
                        {doc.title}
                      </h4>
                      <button
                        type="button"
                        disabled={isActive}
                        onClick={() =>
                          onChangeParams({ ...params, rebalanceMode: key })
                        }
                        className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition ${
                          isActive
                            ? 'bg-emerald-500/20 text-emerald-300 cursor-default'
                            : 'bg-slate-800 hover:bg-emerald-600 text-slate-200 cursor-pointer'
                        }`}
                      >
                        {isActive ? 'Active' : 'Select'}
                      </button>
                    </div>
                    <p className="text-[11px] text-emerald-300">{doc.tagline}</p>
                    <p className="text-[11px] text-slate-300 leading-relaxed">
                      {doc.summary}
                    </p>
                  </div>
                );
              })}
            </div>
          </section>

          {/* 2. Capital Deployment Strategies (matches Deployment Strategy in Sidebar) */}
          <section className="space-y-3 border-t border-slate-800 pt-5">
            <div>
              <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-200">
                2. Capital Deployment Options (Entry Timing)
              </h3>
              <p className="text-xs text-slate-400 mt-1">
                All cohorts use month-end closes: Historical Gauntlet cohorts buy at January month-end (<code>YYYY-01</code>, first return in February); Era Replay cohorts buy at the selected start month-end.
              </p>
              {params.marketTimingStrategy === 'dip_buy_ath_sell' && (
                <p className="text-xs text-amber-300 mt-1.5">
                  Entry timing is currently controlled by the active Dip Buy (-15/-30/-40%) → ATH Sell (+15/+30/+40%) rule.
                </p>
              )}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {DEPLOYMENT_KEYS.map((key) => {
                const doc = DEPLOYMENT_STRATEGY_DOCS[key];
                const isDipControlled = params.marketTimingStrategy === 'dip_buy_ath_sell';
                const isActive = !isDipControlled && params.deploymentStrategy === key;
                return (
                  <div
                    key={key}
                    className={`rounded-xl border p-3.5 space-y-1 ${
                      isActive
                        ? 'bg-violet-500/10 border-violet-500/60'
                        : isDipControlled
                          ? 'bg-slate-950/40 border-slate-800/70 opacity-60'
                          : 'bg-slate-950/60 border-slate-800'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="text-xs font-bold text-slate-100">
                        {doc.title}
                      </h4>
                      <button
                        type="button"
                        disabled={isActive || isDipControlled}
                        onClick={() =>
                          onChangeParams({ ...params, deploymentStrategy: key })
                        }
                        className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition ${
                          isActive
                            ? 'bg-violet-500/20 text-violet-300 cursor-default'
                            : isDipControlled
                              ? 'bg-slate-800/60 text-slate-500 cursor-not-allowed'
                              : 'bg-slate-800 hover:bg-violet-600 text-slate-200 cursor-pointer'
                        }`}
                      >
                        {isActive ? 'Active' : 'Select'}
                      </button>
                    </div>
                    <p className="text-[11px] text-violet-300">{doc.tagline}</p>
                    <p className="text-[11px] text-slate-300 leading-relaxed">
                      {doc.summary}
                    </p>
                  </div>
                );
              })}
            </div>
          </section>

          {/* 3. Market Timing / Crash-Exit Rules (matches Market Timing in Sidebar) */}
          <section className="space-y-3 border-t border-slate-800 pt-5">
            <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-200">
              3. Market Timing / Crash-Exit Rules
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {MARKET_TIMING_KEYS.map((key) => {
                const doc = MARKET_TIMING_STRATEGY_DOCS[key];
                const isActive = params.marketTimingStrategy === key;
                return (
                  <div
                    key={key}
                    className={`rounded-xl border p-3.5 space-y-2 ${
                      isActive
                        ? 'bg-amber-500/10 border-amber-500/60'
                        : 'bg-slate-950/60 border-slate-800'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h4 className="text-xs font-bold text-slate-100">
                        {doc.title}
                      </h4>
                      <button
                        type="button"
                        disabled={isActive}
                        onClick={() =>
                          onChangeParams({ ...params, marketTimingStrategy: key })
                        }
                        className={`px-2.5 py-1 rounded-md text-[11px] font-semibold transition ${
                          isActive
                            ? 'bg-amber-500/20 text-amber-300 cursor-default'
                            : 'bg-slate-800 hover:bg-amber-600 text-slate-200 cursor-pointer'
                        }`}
                      >
                        {isActive ? 'Active' : 'Select'}
                      </button>
                    </div>
                    <p className="text-[11px] text-amber-300">{doc.tagline}</p>
                    <p className="text-[11px] text-slate-300 leading-relaxed">
                      {doc.summary}
                    </p>
                    {key === 'drawdown_exit' && (
                      <div className="space-y-2 pt-2 border-t border-slate-800/80">
                        <div className="space-y-1">
                          <div className="flex justify-between text-[11px]">
                            <span className="text-slate-300">Sell Trigger (Drop from ATH)</span>
                            <span className="font-semibold text-amber-300">
                              -{Math.round(params.drawdownExitDropPct * 100)}%
                            </span>
                          </div>
                          <RangeSlider
                            min={0.05}
                            max={0.5}
                            step={0.05}
                            value={params.drawdownExitDropPct}
                            onChange={(value) =>
                              onChangeParams({
                                ...params,
                                drawdownExitDropPct: value,
                              })
                            }
                            ariaLabel="Sell Trigger (Drop from ATH)"
                            accentClassName="accent-amber-500"
                          />
                        </div>
                        <div className="space-y-1">
                          <div className="flex justify-between text-[11px]">
                            <span className="text-slate-300">Buy-Back Wait Window</span>
                            <span className="font-semibold text-amber-300">
                              {params.drawdownExitReentryMonths}{' '}
                              {params.drawdownExitReentryMonths === 1 ? 'mo' : 'mos'}
                            </span>
                          </div>
                          <RangeSlider
                            min={1}
                            max={36}
                            step={1}
                            value={params.drawdownExitReentryMonths}
                            onChange={(value) =>
                              onChangeParams({
                                ...params,
                                drawdownExitReentryMonths: value,
                              })
                            }
                            ariaLabel="Buy-Back Wait Window"
                            accentClassName="accent-amber-500"
                          />
                        </div>
                        <div className="space-y-1">
                          <div className="flex justify-between text-[11px]">
                            <span className="text-slate-300">Buy-Back Spread</span>
                            <span className="font-semibold text-amber-300">
                              {params.drawdownExitSpreadMonths === 1
                                ? '1 mo (Lump Sum)'
                                : `${params.drawdownExitSpreadMonths} mos`}
                            </span>
                          </div>
                          <RangeSlider
                            min={1}
                            max={24}
                            step={1}
                            value={params.drawdownExitSpreadMonths}
                            onChange={(value) =>
                              onChangeParams({
                                ...params,
                                drawdownExitSpreadMonths: value,
                              })
                            }
                            ariaLabel="Buy-Back Spread"
                            accentClassName="accent-amber-500"
                          />
                        </div>
                        {params.drawdownExitSpreadMonths > 1 && (
                          <div className="space-y-1">
                            <div className="flex justify-between text-[11px]">
                              <span className="text-slate-300">Buy-Back Step Frequency</span>
                              <span className="font-semibold text-amber-300">
                                Every {params.drawdownExitSpreadStepMonths}{' '}
                                {params.drawdownExitSpreadStepMonths === 1 ? 'mo' : 'mos'}
                              </span>
                            </div>
                            <RangeSlider
                              min={1}
                              max={12}
                              step={1}
                              value={params.drawdownExitSpreadStepMonths}
                              onChange={(value) =>
                                onChangeParams({
                                  ...params,
                                  drawdownExitSpreadStepMonths: value,
                                })
                              }
                              ariaLabel="Buy-Back Step Frequency"
                              accentClassName="accent-amber-500"
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* 4. Withdrawal Strategies (matches Drawdown Strategy in Sidebar) */}
          <section className="space-y-3 border-t border-slate-800 pt-5">
            <div className="flex items-center gap-2">
              <Shield className="w-4 h-4 text-emerald-400" />
              <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-200">
                4. Withdrawal Strategies (How You Fund Spending)
              </h3>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {WITHDRAWAL_KEYS.map((key) => {
                const doc = WITHDRAWAL_STRATEGY_DOCS[key];
                const isActive = params.withdrawalStrategy === key;
                return (
                  <div
                    key={key}
                    className={`rounded-xl border p-4 flex flex-col justify-between gap-3 transition ${
                      isActive
                        ? 'bg-emerald-500/10 border-emerald-500/60'
                        : 'bg-slate-950/60 border-slate-800'
                    }`}
                  >
                    <div className="space-y-2.5">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <h4 className="text-sm font-bold text-slate-100">
                            {doc.title}
                          </h4>
                          <p className="text-xs text-emerald-300/90 mt-0.5">
                            {doc.tagline}
                          </p>
                        </div>
                        {isActive && (
                          <span className="inline-flex items-center gap-1 shrink-0 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">
                            <CheckCircle2 className="w-3 h-3" />
                            Active
                          </span>
                        )}
                      </div>

                      <ul className="space-y-1.5 text-xs text-slate-300 list-disc pl-4">
                        {doc.howItWorks.map((bullet) => (
                          <li key={bullet}>{bullet}</li>
                        ))}
                      </ul>

                      <div className="grid grid-cols-1 gap-1.5 pt-1 text-[11px]">
                        <div className="text-emerald-300">
                          <span className="font-semibold">Pros:</span>{' '}
                          <span className="text-slate-300">{doc.pros}</span>
                        </div>
                        <div className="text-amber-300">
                          <span className="font-semibold">Trade-offs:</span>{' '}
                          <span className="text-slate-300">{doc.cons}</span>
                        </div>
                        <div className="text-sky-300">
                          <span className="font-semibold">Best for:</span>{' '}
                          <span className="text-slate-300">{doc.bestFor}</span>
                        </div>
                      </div>
                    </div>

                    <div className="pt-2 border-t border-slate-800/80 flex justify-end">
                      <button
                        type="button"
                        disabled={isActive}
                        onClick={() =>
                          onChangeParams({ ...params, withdrawalStrategy: key })
                        }
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
                          isActive
                            ? 'bg-emerald-500/20 text-emerald-300 cursor-default'
                            : 'bg-slate-800 hover:bg-emerald-600 text-slate-100 cursor-pointer'
                        }`}
                      >
                        {isActive ? 'Currently Selected' : 'Use This Rule'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* 5. 5-Year Cash Reserve Roles (matches 5-Yr Reserve Role in Sidebar) */}
          <section className="space-y-3 border-t border-slate-800 pt-5">
            <div className="flex items-center gap-2">
              <Sparkles className="w-4 h-4 text-sky-400" />
              <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-200">
                5. 5-Year Cash Reserve Role
              </h3>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {RESERVE_KEYS.map((key) => {
                const doc = CASH_RESERVE_MODE_DOCS[key];
                const isActive = params.cashReserveMode === key;
                return (
                  <div
                    key={key}
                    className={`rounded-xl border p-4 flex flex-col justify-between gap-3 ${
                      isActive
                        ? 'bg-sky-500/10 border-sky-500/60'
                        : 'bg-slate-950/60 border-slate-800'
                    }`}
                  >
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <h4 className="text-sm font-bold text-slate-100">
                          {doc.title}
                        </h4>
                        {isActive && (
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-sky-500/20 text-sky-300 border border-sky-500/40">
                            <CheckCircle2 className="w-3 h-3" />
                            Active
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-sky-300">{doc.tagline}</p>
                      <p className="text-xs text-slate-300 leading-relaxed">
                        {doc.summary}
                      </p>
                    </div>
                    <div className="flex justify-end">
                      <button
                        type="button"
                        disabled={isActive}
                        onClick={() =>
                          onChangeParams({ ...params, cashReserveMode: key })
                        }
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
                          isActive
                            ? 'bg-sky-500/20 text-sky-300 cursor-default'
                            : 'bg-slate-800 hover:bg-sky-600 text-slate-100 cursor-pointer'
                        }`}
                      >
                        {isActive ? 'Currently Selected' : 'Use This Role'}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
