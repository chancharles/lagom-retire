import { useMemo, useState } from 'react';
import {
  CartesianGrid,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from 'recharts';
import {
  AlertTriangle,
  Loader2,
  ShieldCheck,
  TrendingDown,
  Trophy,
} from 'lucide-react';
import {
  sliceGauntletSummaryToYears,
  type GauntletCohortSlot,
} from '../engine/simulator';
import type {
  CohortResult,
  GauntletSummary,
  ProvinceCode,
} from '../engine/types';
import { formatCad, formatPct } from '../utils/format';

interface GauntletViewProps {
  summary: GauntletSummary;
  cohortSlots?: GauntletCohortSlot[];
  pendingStartYms?: ReadonlySet<string>;
  realMode: boolean;
  horizonYears: number;
  includePartialHorizon?: boolean;
  tightThresholdPct: number;
  endingWealthAfterTax?: boolean;
  province?: ProvinceCode;
  selectedStartYm: string;
  onSelectCohort: (startYm: string) => void;
}

const CRASH_YEAR_LABELS: Record<number, { short: string; full: string }> = {
  1929: { short: 'Crash', full: '1929 Great Depression Crash' },
  1937: { short: '1937', full: '1937–38 Recession Crash' },
  1966: { short: 'Stagfl.', full: '1966 Stagflation Peak' },
  1973: { short: 'Oil', full: '1973–74 Oil Shock Bear' },
  1987: { short: 'Blk Mon', full: '1987 Black Monday Crash' },
  2000: { short: 'Dot-Com', full: '2000 Dot-Com Bubble Crash' },
  2008: { short: 'GFC', full: '2008 Global Financial Crisis' },
  2020: { short: 'COVID', full: '2020 COVID-19 Crash' },
  2022: { short: 'Rates', full: '2022 Rate-Hike Bear Market' },
};

function formatTightYears(tightMonths: number): string {
  const yrs = tightMonths / 12;
  if (yrs < 0.1) return '<0.1y';
  if (Math.abs(yrs - Math.round(yrs)) < 0.05) return `${Math.round(yrs)}y`;
  return `${yrs.toFixed(1)}y`;
}

export function GauntletView({
  summary,
  cohortSlots,
  pendingStartYms,
  realMode,
  horizonYears,
  includePartialHorizon = false,
  tightThresholdPct,
  endingWealthAfterTax = false,
  province,
  selectedStartYm,
  onSelectCohort,
}: GauntletViewProps) {
  const [selectedRunwayYears, setSelectedRunwayYears] = useState<number | null>(null);
  const runwayPresets = useMemo(
    () => [...[5, 10, 20].filter((y) => y < horizonYears), horizonYears],
    [horizonYears],
  );
  const effectiveHorizonYears =
    selectedRunwayYears !== null && selectedRunwayYears < horizonYears
      ? selectedRunwayYears
      : horizonYears;

  const activeSummary = useMemo(
    () =>
      effectiveHorizonYears === horizonYears
        ? summary
        : sliceGauntletSummaryToYears(
            summary,
            effectiveHorizonYears,
            includePartialHorizon,
            tightThresholdPct,
            province,
          ),
    [
      summary,
      effectiveHorizonYears,
      horizonYears,
      includePartialHorizon,
      tightThresholdPct,
      province,
    ],
  );

  const endingValue = (c: CohortResult) =>
    endingWealthAfterTax
      ? realMode
        ? (c.endingAfterTaxReal ?? c.endingTotalReal)
        : (c.endingAfterTaxNominal ?? c.endingTotalNominal)
      : realMode
        ? c.endingTotalReal
        : c.endingTotalNominal;
  const milestone5Yr = (c: CohortResult) =>
    realMode ? c.wealthAt5YrReal : c.wealthAt5YrNominal;
  const milestone10Yr = (c: CohortResult) =>
    realMode ? c.wealthAt10YrReal : c.wealthAt10YrNominal;
  const formatMilestone = (val: number | null | undefined) =>
    val === null || val === undefined ? '—' : formatCad(val, true);
  const minValue = (c: CohortResult) =>
    realMode ? c.minTotalReal : c.minTotalNominal;

  const medianEnding = endingWealthAfterTax
    ? realMode
      ? (activeSummary.medianEndingAfterTaxReal ?? activeSummary.medianEndingReal)
      : (activeSummary.medianEndingAfterTaxNominal ?? activeSummary.medianEndingNominal)
    : realMode
      ? activeSummary.medianEndingReal
      : activeSummary.medianEndingNominal;
  const median5Yr = realMode
    ? activeSummary.medianWealthAt5YrReal
    : activeSummary.medianWealthAt5YrNominal;
  const median10Yr = realMode
    ? activeSummary.medianWealthAt10YrReal
    : activeSummary.medianWealthAt10YrNominal;
  const p10Ending = endingWealthAfterTax
    ? realMode
      ? (activeSummary.p10EndingAfterTaxReal ?? activeSummary.p10EndingReal)
      : (activeSummary.p10EndingAfterTaxNominal ?? activeSummary.p10EndingNominal)
    : realMode
      ? activeSummary.p10EndingReal
      : activeSummary.p10EndingNominal;
  const worstEnding = endingWealthAfterTax
    ? realMode
      ? (activeSummary.worstEndingAfterTaxReal ?? activeSummary.worstEndingReal)
      : (activeSummary.worstEndingAfterTaxNominal ?? activeSummary.worstEndingNominal)
    : realMode
      ? activeSummary.worstEndingReal
      : activeSummary.worstEndingNominal;

  const scatterData = useMemo(() => {
    return activeSummary.completeCohorts.map((c) => ({
      startYear: c.startYear,
      startYm: c.startYm,
      earlyDrawdownPct: Number((Math.abs(c.maxSp500DrawdownY1to10) * 100).toFixed(1)),
      endingWealthM: Number((endingValue(c) / 1_000_000).toFixed(2)),
      survived: c.survived,
      depletionYear: c.depletionYear,
    }));
  }, [activeSummary.completeCohorts, realMode]);

  const survivedPoints = scatterData.filter((d) => d.survived);
  const failedPoints = scatterData.filter((d) => !d.survived);

  const heatmapCounts = useMemo(() => {
    let survivedComfortable = 0;
    let tight = 0;
    let depleted = 0;
    for (const c of activeSummary.completeCohorts) {
      if (!c.survived) {
        depleted += 1;
      } else if (c.minTotalReal < c.startingTotalCad * tightThresholdPct) {
        tight += 1;
      } else {
        survivedComfortable += 1;
      }
    }
    return {
      survivedComfortable,
      tight,
      depleted,
      total: activeSummary.completeCohorts.length,
    };
  }, [activeSummary.completeCohorts, tightThresholdPct]);

  const { bestCohort, worstCohort } = useMemo(() => {
    let best: CohortResult | null = null;
    let worst: CohortResult | null = null;
    for (const c of activeSummary.completeCohorts) {
      const val = endingValue(c);
      if (!best || val > endingValue(best)) {
        best = c;
      }
      if (!worst) {
        worst = c;
      } else {
        const worstVal = endingValue(worst);
        const isWorse =
          val < worstVal ||
          (val === worstVal &&
            c.depletionYear !== null &&
            (worst.depletionYear === null ||
              c.depletionYear < worst.depletionYear));
        if (isWorse) {
          worst = c;
        }
      }
    }
    return { bestCohort: best, worstCohort: worst };
  }, [activeSummary.completeCohorts, realMode]);

  const bestStartYm = bestCohort?.startYm ?? null;
  const worstStartYm = worstCohort?.startYm ?? null;
  const hasCompleteCohorts = activeSummary.totalCompleteCount > 0;

  const cohortByYm = useMemo(() => {
    const map = new Map<string, CohortResult>();
    for (const c of activeSummary.completeCohorts) {
      map.set(c.startYm, c);
    }
    for (const c of activeSummary.partialCohorts) {
      map.set(c.startYm, c);
    }
    return map;
  }, [activeSummary.completeCohorts, activeSummary.partialCohorts]);

  const { completeSlots, partialSlots } = useMemo(() => {
    if (cohortSlots) {
      const targetMonths = Math.max(12, Math.round(effectiveHorizonYears * 12));
      const complete: GauntletCohortSlot[] = [];
      const partial: GauntletCohortSlot[] = [];
      for (const slot of cohortSlots) {
        const isPartialForView = slot.availableMonths < targetMonths;
        if (isPartialForView && !includePartialHorizon) {
          partial.push(slot);
        } else {
          complete.push(slot);
        }
      }
      return { completeSlots: complete, partialSlots: partial };
    }
    return {
      completeSlots: activeSummary.completeCohorts.map((c, idx) => ({
        seriesIndex: idx,
        startYm: c.startYm,
        startYear: c.startYear,
        isPartial: c.isPartial,
        availableMonths: Math.round(c.yearsSimulated * 12),
      })),
      partialSlots: activeSummary.partialCohorts.map((c, idx) => ({
        seriesIndex: idx,
        startYm: c.startYm,
        startYear: c.startYear,
        isPartial: c.isPartial,
        availableMonths: Math.round(c.yearsSimulated * 12),
      })),
    };
  }, [
    cohortSlots,
    effectiveHorizonYears,
    includePartialHorizon,
    activeSummary.completeCohorts,
    activeSummary.partialCohorts,
  ]);

  const getTileColor = (c: CohortResult) => {
    if (!c.survived) {
      return 'bg-rose-500/20 border-rose-500/60 text-rose-200 hover:bg-rose-500/35';
    }
    if (c.minTotalReal < c.startingTotalCad * tightThresholdPct) {
      return 'bg-amber-500/20 border-amber-500/50 text-amber-200 hover:bg-amber-500/35';
    }
    return 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200 hover:bg-emerald-500/30';
  };

  return (
    <div className="space-y-6">
      {/* Runway View Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-900/80 border border-slate-800 rounded-2xl px-4 py-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-xs font-semibold text-slate-300">Runway:</span>
          <div
            className="inline-flex flex-wrap rounded-xl bg-slate-950 border border-slate-800 p-1 gap-1"
            role="group"
            aria-label="Runway view horizon"
          >
            {runwayPresets.map((yr) => {
              const isActive = effectiveHorizonYears === yr;
              return (
                <button
                  key={yr}
                  type="button"
                  onClick={() => setSelectedRunwayYears(yr === horizonYears ? null : yr)}
                  className={`px-3 py-1 rounded-lg text-xs font-medium transition cursor-pointer ${
                    isActive
                      ? 'bg-sky-600 text-white shadow-sm'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {yr} years
                </button>
              );
            })}
          </div>
        </div>
        <span className="text-[11px] text-slate-400">
          {effectiveHorizonYears < horizonYears
            ? `Evaluating at Year ${effectiveHorizonYears} of your ${horizonYears}-year plan (click any era for full ${horizonYears}y replay)`
            : `Full ${horizonYears}-year plan runway`}
        </span>
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <KpiCard
          icon={<ShieldCheck className="w-5 h-5 text-emerald-400" />}
          label={`${effectiveHorizonYears}-Yr Survival Rate`}
          value={hasCompleteCohorts ? formatPct(activeSummary.survivalRate, 1) : '—'}
          subtext={
            hasCompleteCohorts
              ? `${activeSummary.survivalCount} of ${activeSummary.totalCompleteCount} ${includePartialHorizon ? 'eras incl. partial' : 'complete eras'} (1928–${1928 + activeSummary.totalCompleteCount - 1})`
              : 'Calculating historical eras...'
          }
          accent={
            !hasCompleteCohorts
              ? 'emerald'
              : activeSummary.survivalRate >= 0.9
                ? 'emerald'
                : activeSummary.survivalRate >= 0.75
                  ? 'amber'
                  : 'rose'
          }
        />
        <KpiCard
          icon={<Trophy className="w-5 h-5 text-sky-400" />}
          label={`Median Ending Wealth (${endingWealthAfterTax ? 'After-Tax ' : ''}${realMode ? 'Real' : 'Nominal'})`}
          value={hasCompleteCohorts ? formatCad(medianEnding, true) : '—'}
          subtext={
            hasCompleteCohorts
              ? effectiveHorizonYears > 5
                ? `5y: ${formatMilestone(median5Yr)} · 10y: ${formatMilestone(median10Yr)} (${effectiveHorizonYears}y runway)`
                : `After ${effectiveHorizonYears} yrs of inflation-adjusted spending`
              : `After ${effectiveHorizonYears} yrs of inflation-adjusted spending`
          }
          accent="sky"
        />
        <KpiCard
          icon={<TrendingDown className="w-5 h-5 text-amber-400" />}
          label={`10th-Percentile Outcome`}
          value={hasCompleteCohorts ? formatCad(p10Ending, true) : '—'}
          subtext="Bottom decile of historical start years"
          accent="amber"
        />
        <KpiCard
          icon={<AlertTriangle className="w-5 h-5 text-rose-400" />}
          label="Worst-Case Cohort"
          value={
            !hasCompleteCohorts
              ? '—'
              : activeSummary.worstDepletionYear !== null
                ? `Depleted Yr ${activeSummary.worstDepletionYear}`
                : formatCad(worstEnding, true)
          }
          subtext={
            !hasCompleteCohorts
              ? 'Calculating historical eras...'
              : activeSummary.worstDepletionYear !== null
                ? `Earliest depletion across all ${activeSummary.totalCompleteCount} eras`
                : 'All historical eras survived!'
          }
          accent={activeSummary.worstDepletionYear !== null ? 'rose' : 'emerald'}
        />
      </div>

      {/* Start-Year Heatmap */}
      <section className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-100">
              Historical Start-Year Heatmap ({includePartialHorizon ? `${effectiveHorizonYears}-Year Runway, incl. Partial Eras` : `${effectiveHorizonYears}-Year Complete Eras`})
            </h3>
            <p className="text-xs text-slate-400">
              Each cohort buys at January month-end (<code>YYYY-01</code>), with the first monthly return in February. Click any start year to inspect its full replay.
            </p>
          </div>
          <div className="flex flex-col items-start lg:items-end gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/10 border border-emerald-500/30 px-2.5 py-1 text-emerald-300">
                <span className="w-2.5 h-2.5 rounded-sm bg-emerald-500/40 border border-emerald-500" />
                Survived / Thrived: <strong>{heatmapCounts.survivedComfortable}</strong>
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/10 border border-amber-500/30 px-2.5 py-1 text-amber-300">
                <span className="w-2.5 h-2.5 rounded-sm bg-amber-500/40 border border-amber-500" />
                Tight (&lt;{Math.round(tightThresholdPct * 100)}% min real): <strong>{heatmapCounts.tight}</strong>
              </span>
              <span className="inline-flex items-center gap-1.5 rounded-full bg-rose-500/10 border border-rose-500/30 px-2.5 py-1 text-rose-300">
                <span className="w-2.5 h-2.5 rounded-sm bg-rose-500/40 border border-rose-500" />
                Depleted: <strong>{heatmapCounts.depleted}</strong>
              </span>
              <span className="text-[11px] text-slate-400 pl-1">
                ({heatmapCounts.total} total)
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-violet-500/15 border border-violet-400/60 px-2.5 py-0.5 text-violet-200">
                <span className="w-2 h-2 rounded-full bg-violet-400" />
                Market Crash Year
              </span>
              {bestCohort && (
                <button
                  type="button"
                  onClick={() => onSelectCohort(bestCohort.startYm)}
                  className="inline-flex items-center gap-1 rounded-full bg-yellow-500/15 border border-yellow-400/60 px-2.5 py-0.5 text-yellow-200 hover:bg-yellow-500/25 transition cursor-pointer"
                  title={`Click to inspect highest-return cohort (${bestCohort.startYm})`}
                >
                  <span>★ Highest Return:</span>
                  <strong>
                    {bestCohort.startYear} ({formatCad(endingValue(bestCohort), true)})
                  </strong>
                </button>
              )}
              {worstCohort && (
                <button
                  type="button"
                  onClick={() => onSelectCohort(worstCohort.startYm)}
                  className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 border border-rose-400/60 px-2.5 py-0.5 text-rose-200 hover:bg-rose-500/25 transition cursor-pointer"
                  title={`Click to inspect lowest-return cohort (${worstCohort.startYm})`}
                >
                  <span>▼ Lowest Return:</span>
                  <strong>
                    {worstCohort.startYear} (
                    {worstCohort.survived
                      ? formatCad(endingValue(worstCohort), true)
                      : `Yr ${worstCohort.depletionYear}`}
                    )
                  </strong>
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-6 sm:grid-cols-8 md:grid-cols-10 gap-2">
          {completeSlots.map((slot) => {
            const c = cohortByYm.get(slot.startYm);
            const isPending = Boolean(pendingStartYms?.has(slot.startYm));
            const crash = CRASH_YEAR_LABELS[slot.startYear];

            if (!c) {
              const selectedRing =
                selectedStartYm === slot.startYm
                  ? 'ring-2 ring-white'
                  : crash
                    ? 'ring-1 ring-violet-400/80'
                    : '';
              return (
                <button
                  key={slot.startYm}
                  type="button"
                  onClick={() => onSelectCohort(slot.startYm)}
                  aria-busy={isPending || undefined}
                  className={`relative rounded-lg border px-1.5 py-2 text-center transition cursor-pointer bg-slate-800/40 border-slate-700/60 text-slate-300 hover:bg-slate-800/70 ${selectedRing}`}
                  title={`${slot.startYm}: Updating… Click to inspect replay${crash ? ` · ${crash.full}` : ''}`}
                >
                  <div className="text-xs font-bold">{slot.startYear}</div>
                  <div className="my-1 flex justify-center">
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-400" />
                  </div>
                  {crash && (
                    <div className="text-[9px] font-semibold text-violet-300 leading-tight truncate mt-0.5">
                      {crash.short}
                    </div>
                  )}
                </button>
              );
            }

            const isBest = c.startYm === bestStartYm;
            const isWorst = c.startYm === worstStartYm;
            const highlightRing =
              selectedStartYm === c.startYm
                ? 'ring-2 ring-white'
                : isBest
                  ? 'ring-2 ring-yellow-400 shadow-sm shadow-yellow-400/20'
                  : isWorst
                    ? 'ring-2 ring-rose-400 shadow-sm shadow-rose-400/20'
                    : crash
                      ? 'ring-1 ring-violet-400/80'
                      : '';
            const isTight =
              c.survived && c.minTotalReal < c.startingTotalCad * tightThresholdPct;
            const tightLabel =
              c.tightMonths > 0 ? formatTightYears(c.tightMonths) : null;
            const tooltipTags = [
              `5y: ${formatMilestone(milestone5Yr(c))}`,
              `10y: ${formatMilestone(milestone10Yr(c))}`,
              c.survived ? `Min: ${formatCad(minValue(c), true)}` : null,
              tightLabel ? `Tight: ${tightLabel}` : null,
              isBest ? 'Highest Return' : null,
              isWorst ? 'Lowest Return' : null,
              crash ? crash.full : null,
              isPending ? 'Updating…' : null,
            ].filter(Boolean);
            const outcomeText = c.survived
              ? `Survived (${formatCad(endingValue(c), true)})`
              : `Depleted Yr ${c.depletionYear}`;

            return (
              <button
                key={c.startYm}
                type="button"
                onClick={() => onSelectCohort(c.startYm)}
                aria-busy={isPending || undefined}
                className={`relative rounded-lg border px-1.5 py-2 text-center transition cursor-pointer ${getTileColor(c)} ${highlightRing}`}
                title={`${c.startYm}: ${outcomeText}${tooltipTags.length > 0 ? ` · ${tooltipTags.join(' · ')}` : ''}`}
              >
                {isPending && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1 right-1"
                  >
                    <Loader2 className="w-3 h-3 animate-spin text-emerald-300" />
                  </span>
                )}
                <div className={isPending ? 'opacity-65' : undefined}>
                  <div className="text-xs font-bold">{c.startYear}</div>
                  <div className="text-[9px] opacity-60 leading-tight">
                    ends {c.endYm.slice(0, 4)}
                  </div>
                  <div className="text-[10px] opacity-85 truncate">
                    {c.survived ? formatCad(endingValue(c), true) : `Yr ${c.depletionYear}`}
                  </div>
                  {isTight && tightLabel && (
                    <div className="text-[9px] font-medium text-amber-300 leading-tight truncate">
                      Tight {tightLabel}
                    </div>
                  )}
                  {isBest && (
                    <div className="text-[9px] font-bold text-yellow-300 leading-tight mt-0.5">
                      ★ Best
                    </div>
                  )}
                  {isWorst && (
                    <div className="text-[9px] font-bold text-rose-300 leading-tight mt-0.5">
                      ▼ Worst
                    </div>
                  )}
                  {crash && (
                    <div className="text-[9px] font-semibold text-violet-300 leading-tight truncate mt-0.5">
                      {crash.short}
                    </div>
                  )}
                </div>
              </button>
            );
          })}
        </div>

        {partialSlots.length > 0 && (
          <div className="pt-3 border-t border-slate-800/80 space-y-2">
            <div className="text-xs font-medium text-slate-400">
              Partial-Horizon Stress Tests (&lt;{effectiveHorizonYears} yrs available through 2026-11)
              {' · '}
              Partial Survival Rate:{' '}
              <strong className="text-slate-200">
                {activeSummary.partialCohorts.length > 0
                  ? `${activeSummary.partialCohorts.filter((c) => c.survived).length} of ${activeSummary.partialCohorts.length} (${formatPct(activeSummary.partialCohorts.filter((c) => c.survived).length / activeSummary.partialCohorts.length, 1)})`
                  : 'Calculating...'}
              </strong>
            </div>
            <div className="grid grid-cols-6 sm:grid-cols-8 md:grid-cols-10 gap-2">
              {partialSlots.map((slot) => {
                const c = cohortByYm.get(slot.startYm);
                const isPending = Boolean(pendingStartYms?.has(slot.startYm));
                const crash = CRASH_YEAR_LABELS[slot.startYear];

                if (!c) {
                  const selectedRing =
                    selectedStartYm === slot.startYm
                      ? 'ring-2 ring-white'
                      : crash
                        ? 'ring-1 ring-violet-400/80'
                        : '';
                  return (
                    <button
                      key={slot.startYm}
                      type="button"
                      onClick={() => onSelectCohort(slot.startYm)}
                      aria-busy={isPending || undefined}
                      className={`relative rounded-md border px-1.5 py-1.5 text-center text-[11px] transition cursor-pointer bg-slate-800/40 border-slate-700/60 text-slate-300 hover:bg-slate-800/70 ${selectedRing}`}
                      title={`${slot.startYm}: Updating… Click to inspect replay${crash ? ` · ${crash.full}` : ''}`}
                    >
                      <div className="font-semibold">{slot.startYear}</div>
                      <div className="my-0.5 flex justify-center">
                        <Loader2 className="w-3 h-3 animate-spin text-emerald-400" />
                      </div>
                      {crash && (
                        <div className="text-[9px] font-semibold text-violet-300 leading-tight truncate">
                          {crash.short}
                        </div>
                      )}
                    </button>
                  );
                }

                return (
                  <button
                    key={c.startYm}
                    type="button"
                    onClick={() => onSelectCohort(c.startYm)}
                    aria-busy={isPending || undefined}
                    className={`relative rounded-md border px-1.5 py-1.5 text-center text-[11px] transition cursor-pointer ${getTileColor(c)} ${
                      selectedStartYm === c.startYm
                        ? 'ring-2 ring-white'
                        : crash
                          ? 'ring-1 ring-violet-400/80'
                          : ''
                    }`}
                    title={`${c.startYm} (${c.yearsSimulated} yrs elapsed): ${c.survived ? `Survived (${formatCad(endingValue(c), true)})` : `Depleted Yr ${c.depletionYear}`} · 5y: ${formatMilestone(milestone5Yr(c))} · 10y: ${formatMilestone(milestone10Yr(c))}${crash ? ` · ${crash.full}` : ''}${isPending ? ' · Updating…' : ''}`}
                  >
                    {isPending && (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute top-1 right-1"
                      >
                        <Loader2 className="w-2.5 h-2.5 animate-spin text-emerald-300" />
                      </span>
                    )}
                    <div className={isPending ? 'opacity-65' : undefined}>
                      <div className="font-semibold">{c.startYear}</div>
                      <div className="text-[9px] opacity-60 leading-tight">ends {c.endYm.slice(0, 4)}</div>
                      <div className="text-[10px] opacity-85 truncate">
                        {c.survived ? formatCad(endingValue(c), true) : `Yr ${c.depletionYear}`}
                      </div>
                      {crash && (
                        <div className="text-[9px] font-semibold text-violet-300 leading-tight truncate">
                          {crash.short}
                        </div>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </section>

      {/* Drawdown Impact Scatter Plot */}
      <section className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 space-y-3">
        <div>
          <h3 className="text-base font-semibold text-slate-100">
            Sequence-of-Returns Drawdown Impact (Years 1–10 Market Drop vs. Ending Wealth)
          </h3>
          <p className="text-xs text-slate-400">
            Each dot is a historical retirement start year. Larger early equity drawdowns compress terminal wealth and drive failures.
          </p>
        </div>

        <div className="h-72 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <ScatterChart margin={{ top: 12, right: 18, bottom: 20, left: 10 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
              <XAxis
                type="number"
                dataKey="earlyDrawdownPct"
                name="Max Y1–10 S&P Drawdown"
                unit="%"
                stroke="#94a3b8"
                fontSize={11}
                label={{
                  value: 'Max S&P 500 Drawdown in Years 1–10 (%)',
                  position: 'bottom',
                  fill: '#94a3b8',
                  fontSize: 11,
                }}
              />
              <YAxis
                type="number"
                dataKey="endingWealthM"
                name="Ending Wealth"
                unit="M"
                stroke="#94a3b8"
                fontSize={11}
                label={{
                  value: `Ending Wealth (${realMode ? 'Real' : 'Nominal'} CAD $M)`,
                  angle: -90,
                  position: 'insideLeft',
                  fill: '#94a3b8',
                  fontSize: 11,
                }}
              />
              <ZAxis range={[60, 60]} />
              <Tooltip
                cursor={{ strokeDasharray: '3 3' }}
                contentStyle={{
                  backgroundColor: '#0f172a',
                  borderColor: '#334155',
                  borderRadius: '0.75rem',
                  fontSize: '12px',
                }}
                formatter={(value: number, name: string) => [
                  name === 'Ending Wealth' ? `$${value}M CAD` : `${value}%`,
                  name,
                ]}
                labelFormatter={(_label, payload) => {
                  const pt = payload?.[0]?.payload as {
                    startYm?: string;
                    survived?: boolean;
                    depletionYear?: number | null;
                  } | undefined;
                  if (!pt) return '';
                  return `${pt.startYm} (${pt.survived ? 'Survived' : `Depleted Yr ${pt.depletionYear}`})`;
                }}
              />
              <Scatter name="Survived" data={survivedPoints} fill="#10b981" />
              <Scatter name="Depleted" data={failedPoints} fill="#f43f5e" />
            </ScatterChart>
          </ResponsiveContainer>
        </div>
      </section>
    </div>
  );
}

interface KpiCardProps {
  icon: React.ReactNode;
  label: string;
  value: string;
  subtext: string;
  accent: 'emerald' | 'sky' | 'amber' | 'rose';
}

function KpiCard({ icon, label, value, subtext, accent }: KpiCardProps) {
  const accentRing = {
    emerald: 'border-emerald-500/30',
    sky: 'border-sky-500/30',
    amber: 'border-amber-500/30',
    rose: 'border-rose-500/30',
  }[accent];

  return (
    <div
      className={`bg-slate-900/85 border ${accentRing} rounded-2xl p-4 space-y-1.5`}
    >
      <div className="flex items-center justify-between text-xs text-slate-400">
        <span>{label}</span>
        {icon}
      </div>
      <div className="text-2xl font-bold tracking-tight text-slate-50">
        {value}
      </div>
      <div className="text-[11px] text-slate-400">{subtext}</div>
    </div>
  );
}
