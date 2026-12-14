import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

type SeriesKey =
  | 'cashReserve'
  | 'undeployedCash'
  | 'equities'
  | 'nonReg'
  | 'tfsa'
  | 'rrsp'
  | 'annualExpense';
import {
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  Calendar,
  Clock,
  Coins,
  Info,
  Receipt,
  TrendingDown,
  Wallet,
  X,
} from 'lucide-react';
import { CRISIS_PRESETS, findIndexByYm } from '../engine/sp500';
import { simulateCohort } from '../engine/simulator';
import type {
  DailyPoint,
  MonthlyPoint,
  NasdaqLookup,
  ScheduledExpenseCommand,
  SimulationParams,
  TradeTransaction,
} from '../engine/types';
import { formatCad, formatPct } from '../utils/format';
import { findClosestTransactionIndices } from '../utils/transactionJump';

interface ReplayViewProps {
  series: MonthlyPoint[];
  dailySeries?: DailyPoint[];
  nasdaqSeries?: MonthlyPoint[];
  nasdaqDailySeries?: DailyPoint[];
  nasdaqLookup?: NasdaqLookup;
  params: SimulationParams;
  realMode: boolean;
  selectedStartYm: string;
  scheduledExpenses: ScheduledExpenseCommand[];
  onSelectStartYm: (ym: string) => void;
}

export function ReplayView({
  series,
  dailySeries,
  nasdaqSeries,
  nasdaqDailySeries,
  nasdaqLookup,
  params,
  realMode,
  selectedStartYm,
  scheduledExpenses,
  onSelectStartYm,
}: ReplayViewProps) {
  const [visibleSeries, setVisibleSeries] = useState<Record<SeriesKey, boolean>>({
    cashReserve: true,
    undeployedCash: true,
    equities: true,
    nonReg: true,
    tfsa: true,
    rrsp: true,
    annualExpense: true,
  });

  const toggleSeries = (key: SeriesKey) => {
    setVisibleSeries((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const [hoveredTx, setHoveredTx] = useState<{
    tx: TradeTransaction;
    ndxClose: number | null;
    x: number;
    y: number;
  } | null>(null);

  const [visibleTxTypes, setVisibleTxTypes] = useState<
    Record<TradeTransaction['type'], boolean>
  >({
    buy: true,
    sell: true,
    expense_sell: true,
    tax: true,
    wait: true,
    withdrawal: true,
    dividend: true,
    interest: true,
    income: true,
  });
  const [showScheduledTransactions, setShowScheduledTransactions] = useState(true);

  const toggleTxType = (type: TradeTransaction['type']) => {
    setVisibleTxTypes((prev) => ({ ...prev, [type]: !prev[type] }));
  };

  const startIdx = useMemo(
    () => findIndexByYm(series, selectedStartYm),
    [series, selectedStartYm],
  );

  const cohort = useMemo(
    () =>
      simulateCohort(series, startIdx, params, dailySeries, {
        recordTransactions: true,
        nasdaqLookup,
        scheduledExpenses,
      }),
    [series, startIdx, params, dailySeries, nasdaqLookup, scheduledExpenses],
  );

  const nasdaqByYm = useMemo(() => {
    const map = new Map<string, MonthlyPoint>();
    if (!nasdaqSeries) return map;
    for (const pt of nasdaqSeries) {
      map.set(pt.ym, pt);
    }
    return map;
  }, [nasdaqSeries]);

  const nasdaqDailyByDate = useMemo(() => {
    const map = new Map<string, number>();
    if (!nasdaqDailySeries) return map;
    for (const pt of nasdaqDailySeries) {
      map.set(pt.date, pt.close);
    }
    return map;
  }, [nasdaqDailySeries]);

  const transactions = cohort.transactions ?? [];
  const buyCount = transactions.filter((t) => t.type === 'buy').length;
  const sellCount = transactions.filter((t) => t.type === 'sell').length;
  const expenseSellCount = transactions.filter((t) => t.type === 'expense_sell').length;
  const taxCount = transactions.filter((t) => t.type === 'tax').length;
  const waitCount = transactions.filter((t) => t.type === 'wait').length;
  const withdrawalCount = transactions.filter((t) => t.type === 'withdrawal').length;
  const dividendCount = transactions.filter((t) => t.type === 'dividend').length;
  const interestCount = transactions.filter((t) => t.type === 'interest').length;
  const incomeCount = transactions.filter((t) => t.type === 'income').length;
  const scheduledTransactionCount = transactions.filter((t) => t.commandSource === 'scheduled').length;
  const filteredTransactions = transactions.filter(
    (t) => visibleTxTypes[t.type] && (showScheduledTransactions || t.commandSource !== 'scheduled'),
  );

  const txSectionRef = useRef<HTMLDivElement | null>(null);
  const txContainerRef = useRef<HTMLDivElement | null>(null);
  const txRowRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());
  const [highlightedTx, setHighlightedTx] = useState<{
    clickedYm: string;
    matchedYm: string;
    indices: Set<number>;
  } | null>(null);

  useEffect(() => {
    setHighlightedTx(null);
  }, [selectedStartYm, cohort, visibleTxTypes, showScheduledTransactions]);

  const handlePortfolioChartClick = (state: {
    activeLabel?: string | number;
    activePayload?: ReadonlyArray<{ payload?: { ym?: string } }>;
  } | null | undefined) => {
    const clickedYm =
      typeof state?.activeLabel === 'string'
        ? state.activeLabel
        : state?.activePayload?.[0]?.payload?.ym;
    if (!clickedYm) return;

    const match = findClosestTransactionIndices(filteredTransactions, clickedYm);
    if (!match) return;

    setHighlightedTx({
      clickedYm,
      matchedYm: match.matchedYm,
      indices: new Set(match.indices),
    });

    txSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    const container = txContainerRef.current;
    const row = txRowRefs.current.get(match.indices[0]);
    if (container && row) {
      const containerRect = container.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const stickyHeaderHeight =
        container.querySelector('thead')?.getBoundingClientRect().height ?? 32;
      const targetScrollTop =
        container.scrollTop + (rowRect.top - containerRect.top) - stickyHeaderHeight - 8;
      container.scrollTo({
        top: Math.max(0, targetScrollTop),
        behavior: 'smooth',
      });
    }
  };

  // Sample quarterly or every 3 months for crisp chart rendering (keep month 0 & final month)
  const chartData = useMemo(() => {
    const scheduledExpensesByYear = new Map<number, { nominal: number; real: number }>();
    const [cohortStartYear, cohortStartMonth] = selectedStartYm.split('-').map(Number);
    for (const tx of transactions) {
      if (tx.commandSource !== 'scheduled' || tx.type === 'income' || tx.requestedNominal === undefined) continue;
      const appliedDate = tx.appliedDate ?? tx.date;
      const [eventYear, eventMonth] = appliedDate.slice(0, 7).split('-').map(Number);
      const monthOffset = Math.max(1, (eventYear - cohortStartYear) * 12 + eventMonth - cohortStartMonth);
      const yearNumber = Math.ceil(monthOffset / 12);
      const expenseTotal = scheduledExpensesByYear.get(yearNumber) ?? { nominal: 0, real: 0 };
      expenseTotal.nominal += tx.requestedNominal;
      expenseTotal.real += tx.requestedNominal / Math.pow(1 + params.inflationRate, monthOffset / 12);
      scheduledExpensesByYear.set(yearNumber, expenseTotal);
    }

    const out: Array<{
      ym: string;
      yearLabel: string;
      equities: number;
      cashReserve: number;
      undeployedCash: number;
      total: number;
      nonReg: number;
      tfsa: number;
      rrsp: number;
      annualExpense: number;
      sp500Close: number;
      sp500DrawdownPct: number;
      nasdaqClose: number | null;
      nasdaqDrawdownPct: number | null;
      annualWithdrawal: number;
    }> = [];

    let localPeakNasdaq = 0;

    for (let i = 0; i < cohort.snapshots.length; i += 1) {
      const s = cohort.snapshots[i];
      const ndxPt = nasdaqByYm.get(s.ym);
      let ndxDdPct: number | null = null;
      if (ndxPt) {
        if (ndxPt.close > localPeakNasdaq) {
          localPeakNasdaq = ndxPt.close;
        }
        ndxDdPct =
          localPeakNasdaq > 0
            ? Number(((ndxPt.close / localPeakNasdaq - 1) * 100).toFixed(1))
            : 0;
      }

      if (i !== 0 && i !== cohort.snapshots.length - 1 && i % 3 !== 0) {
        continue;
      }
      out.push({
        ym: s.ym,
        yearLabel: `Yr ${(s.monthIndex / 12).toFixed(0)}`,
        equities: Math.round(realMode ? s.equitiesReal : s.equitiesNominal),
        cashReserve: Math.round(realMode ? s.cashReserveReal : s.cashReserveNominal),
        undeployedCash: Math.round(
          realMode ? s.undeployedCashReal : s.undeployedCashNominal,
        ),
        total: Math.round(realMode ? s.totalReal : s.totalNominal),
        nonReg: Math.round(realMode ? s.nonRegReal : s.nonRegNominal),
        tfsa: Math.round(realMode ? s.tfsaReal : s.tfsaNominal),
        rrsp: Math.round(realMode ? s.rrspReal : s.rrspNominal),
        annualExpense: Math.round(
          (realMode ? s.annualExpenseReal : s.annualExpenseNominal) +
            (realMode
              ? scheduledExpensesByYear.get(s.yearNumber)?.real ?? 0
              : scheduledExpensesByYear.get(s.yearNumber)?.nominal ?? 0),
        ),
        sp500Close: s.sp500Close,
        sp500DrawdownPct: Number((s.sp500Drawdown * 100).toFixed(1)),
        nasdaqClose: ndxPt ? ndxPt.close : null,
        nasdaqDrawdownPct: ndxDdPct,
        annualWithdrawal: Math.round(
          (realMode ? s.withdrawalReal : s.withdrawalNominal) * 12,
        ),
      });
    }
    return out;
  }, [cohort, nasdaqByYm, realMode, transactions, selectedStartYm, params.inflationRate]);

  const validStartYms = useMemo(
    () => series.filter((p) => p.year >= 1928 && p.month === 1).map((p) => p.ym),
    [series],
  );

  const activePreset = CRISIS_PRESETS.find((p) => p.ym === selectedStartYm);

  const formatTooltipLabel = (
    label: string | number,
    payload?: ReadonlyArray<{ payload?: { sp500Close?: number; nasdaqClose?: number | null } }>,
  ) => {
    const pt = payload?.[0]?.payload;
    const close = pt?.sp500Close;
    const ndxClose = pt?.nasdaqClose;
    const parts: string[] = [String(label)];
    if (typeof close === 'number' && Number.isFinite(close)) {
      parts.push(
        `S&P 500: ${close.toLocaleString('en-US', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}`,
      );
    }
    if (typeof ndxClose === 'number' && Number.isFinite(ndxClose)) {
      parts.push(
        `NASDAQ: ${ndxClose.toLocaleString('en-US', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        })}`,
      );
    }
    return parts.join(' · ');
  };

  return (
    <div className="space-y-6">
      {/* Start Date & Crisis Presets */}
      <section className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-100">
              Historical Era Deep-Dive Replay
            </h3>
            <p className="text-xs text-slate-400">
              Cohorts initialize at the month-end close of the selected start month, with returns starting the following {params.simulationGranularity === 'daily' ? 'trading day (daily triggers)' : 'month'}. Inspect portfolio survival, cash-bucket defense, and S&amp;P 500 drawdowns.
            </p>
          </div>
          <label className="flex items-center gap-2 text-xs">
            <Calendar className="w-4 h-4 text-slate-400" />
            <span className="text-slate-300">Start Month:</span>
            <select
              value={
                series.some((p) => p.ym === selectedStartYm)
                  ? selectedStartYm
                  : validStartYms[0]
              }
              onChange={(e) => onSelectStartYm(e.target.value)}
              className="rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs text-slate-100"
            >
              {CRISIS_PRESETS.map((p) => (
                <option key={p.id} value={p.ym}>
                  {p.label}
                </option>
              ))}
              <optgroup label="All January Start Years (1928–2025)">
                {validStartYms.map((ym) => (
                  <option key={ym} value={ym}>
                    {ym}
                  </option>
                ))}
              </optgroup>
            </select>
          </label>
        </div>

        <div className="flex flex-wrap gap-2">
          {CRISIS_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => onSelectStartYm(preset.ym)}
              className={`px-3 py-1.5 rounded-lg text-xs border transition cursor-pointer ${
                selectedStartYm === preset.ym
                  ? 'bg-emerald-500/20 border-emerald-500 text-emerald-200 font-semibold'
                  : 'bg-slate-950/70 border-slate-800 text-slate-300 hover:border-slate-600'
              }`}
            >
              {preset.shortLabel}
            </button>
          ))}
        </div>

        {activePreset && (
          <div className="text-xs text-slate-300 bg-slate-950/60 border border-slate-800 rounded-xl px-3.5 py-2.5">
            <strong>{activePreset.label}:</strong> {activePreset.description}
          </div>
        )}

        {cohort.isPartial && (
          <div className="flex items-center gap-2 text-xs text-amber-200 bg-amber-500/10 border border-amber-500/30 rounded-xl px-3.5 py-2.5">
            <AlertCircle className="w-4 h-4 shrink-0 text-amber-400" />
            <span>
              <strong>Partial-Horizon Stress Test:</strong> Only{' '}
              {cohort.yearsSimulated} years of data exist from {cohort.startYm} to{' '}
              {cohort.endYm} (short of {params.horizonYears} years).
            </span>
          </div>
        )}
      </section>

      {/* Cohort Outcome Strip */}
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <StatPill
          label="Verdict"
          value={
            cohort.survived
              ? `Survived (${cohort.yearsSimulated}y)`
              : `Depleted Yr ${cohort.depletionYear}`
          }
          tone={cohort.survived ? 'emerald' : 'rose'}
        />
        <StatPill
          label={`Ending Wealth (${params.endingWealthAfterTax ? 'After-Tax ' : ''}${realMode ? 'Real' : 'Nominal'})`}
          value={formatCad(
            params.endingWealthAfterTax
              ? realMode
                ? (cohort.endingAfterTaxReal ?? cohort.endingTotalReal)
                : (cohort.endingAfterTaxNominal ?? cohort.endingTotalNominal)
              : realMode
                ? cohort.endingTotalReal
                : cohort.endingTotalNominal,
            true,
          )}
          subtext={`${
            params.endingWealthAfterTax
              ? `Est. Tax: -${formatCad(
                  realMode
                    ? (cohort.endingEstateTaxReal ?? 0)
                    : (cohort.endingEstateTaxNominal ?? 0),
                  true,
                )} · `
              : ''
          }5y: ${
            (realMode ? cohort.wealthAt5YrReal : cohort.wealthAt5YrNominal) == null
              ? '—'
              : formatCad((realMode ? cohort.wealthAt5YrReal : cohort.wealthAt5YrNominal)!, true)
          } · 10y: ${
            (realMode ? cohort.wealthAt10YrReal : cohort.wealthAt10YrNominal) == null
              ? '—'
              : formatCad((realMode ? cohort.wealthAt10YrReal : cohort.wealthAt10YrNominal)!, true)
          }`}
          tone="sky"
        />
        <StatPill
          label="Min Real Wealth"
          value={formatCad(cohort.minTotalReal, true)}
          tone={cohort.minTotalReal < cohort.startingTotalCad * params.tightThresholdPct ? 'amber' : 'slate'}
        />
        <StatPill
          label="Max Real Portfolio DD"
          value={formatPct(cohort.maxRealPortfolioDrawdown, 1)}
          tone="amber"
        />
        <StatPill
          label="Longest Underwater"
          value={`${(cohort.longestUnderwaterMonths / 12).toFixed(1)} yrs`}
          tone="slate"
        />
      </div>

      {/* Synchronized Portfolio Stacked Area Chart */}
      <section className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="text-sm font-semibold text-slate-100">
            Portfolio Balance by Sleeve ({realMode ? "Today's Dollars / Real" : 'Nominal CAD'})
          </h4>
          <span className="text-xs text-slate-400">
            {cohort.startYm} → {cohort.endYm} · Click chart to jump to transactions
          </span>
        </div>

        <div className="flex flex-wrap gap-1.5">
          {(
            [
              { key: 'cashReserve', label: '5-Yr Cash Reserve', color: '#38bdf8' },
              { key: 'undeployedCash', label: 'Cash / Fixed Income', color: '#a78bfa' },
              {
                key: 'equities',
                label:
                  params.nasdaqEquityPct > 0
                    ? `Equities (${Math.round((1 - params.nasdaqEquityPct) * 100)}% S&P / ${Math.round(params.nasdaqEquityPct * 100)}% NDX)`
                    : 'Equities (S&P 500 TR Proxy)',
                color: '#34d399',
              },
              { key: 'nonReg', label: 'Non-Reg Balance', color: '#f472b6' },
              { key: 'tfsa', label: 'TFSA Balance', color: '#2dd4bf' },
              { key: 'rrsp', label: 'RRSP Balance', color: '#fb923c' },
              { key: 'annualExpense', label: 'Annual Expense (incl. ad-hoc)', color: '#f8fafc', dashed: true },
            ] as { key: SeriesKey; label: string; color: string; dashed?: boolean }[]
          ).map(({ key, label, color, dashed }) => {
            const active = visibleSeries[key];
            return (
              <button
                key={key}
                type="button"
                onClick={() => toggleSeries(key)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium border transition-all ${
                  active
                    ? 'bg-slate-800/90 border-slate-700 text-slate-200 hover:border-slate-500'
                    : 'bg-slate-900/40 border-slate-800/60 text-slate-500 opacity-50 line-through hover:opacity-75'
                }`}
              >
                <span
                  className="inline-block w-2.5 h-2.5 rounded-full shrink-0"
                  style={{
                    backgroundColor: dashed ? 'transparent' : color,
                    border: dashed ? `2px dashed ${color}` : undefined,
                  }}
                />
                {label}
              </button>
            );
          })}
        </div>

        <div className="h-80 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart
              data={chartData}
              syncId="replaySync"
              onClick={handlePortfolioChartClick}
              style={{ cursor: 'pointer' }}
            >
              <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
              <XAxis dataKey="ym" stroke="#94a3b8" fontSize={11} minTickGap={30} />
              <YAxis
                yAxisId="left"
                stroke="#94a3b8"
                fontSize={11}
                tickFormatter={(v: number) => formatCad(v, true)}
              />
              <YAxis
                yAxisId="right"
                orientation="right"
                stroke={visibleSeries.annualExpense ? '#e2e8f0' : 'transparent'}
                tick={visibleSeries.annualExpense ? { fill: '#e2e8f0', fontSize: 11 } : false}
                tickLine={visibleSeries.annualExpense}
                axisLine={visibleSeries.annualExpense}
                tickFormatter={(v: number) => formatCad(v, true)}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: '#0f172a',
                  borderColor: '#334155',
                  borderRadius: '0.75rem',
                  fontSize: '12px',
                }}
                labelFormatter={formatTooltipLabel}
                formatter={(val: number, name: string) => [formatCad(val), name]}
              />
              <Area
                yAxisId="left"
                type="monotone"
                dataKey="cashReserve"
                stackId="1"
                name="5-Yr Cash Reserve"
                stroke="#38bdf8"
                strokeOpacity={visibleSeries.cashReserve ? 1 : 0}
                fill="#0284c7"
                fillOpacity={visibleSeries.cashReserve ? 0.35 : 0}
                activeDot={visibleSeries.cashReserve ? { r: 4 } : false}
                tooltipType={visibleSeries.cashReserve ? undefined : 'none'}
                isAnimationActive={false}
              />
              <Area
                yAxisId="left"
                type="monotone"
                dataKey="undeployedCash"
                stackId="1"
                name="Cash / Fixed Income"
                stroke="#a78bfa"
                strokeOpacity={visibleSeries.undeployedCash ? 1 : 0}
                fill="#7c3aed"
                fillOpacity={visibleSeries.undeployedCash ? 0.3 : 0}
                activeDot={visibleSeries.undeployedCash ? { r: 4 } : false}
                tooltipType={visibleSeries.undeployedCash ? undefined : 'none'}
                isAnimationActive={false}
              />
              <Area
                yAxisId="left"
                type="monotone"
                dataKey="equities"
                stackId="1"
                name={
                  params.nasdaqEquityPct > 0
                    ? `Equities (${Math.round((1 - params.nasdaqEquityPct) * 100)}% S&P / ${Math.round(params.nasdaqEquityPct * 100)}% NDX)`
                    : 'Equities (S&P 500 TR Proxy)'
                }
                stroke="#34d399"
                strokeOpacity={visibleSeries.equities ? 1 : 0}
                fill="#059669"
                fillOpacity={visibleSeries.equities ? 0.35 : 0}
                activeDot={visibleSeries.equities ? { r: 4 } : false}
                tooltipType={visibleSeries.equities ? undefined : 'none'}
                isAnimationActive={false}
              />
              <Line
                yAxisId="left"
                type="monotone"
                dataKey="nonReg"
                name="Non-Reg Balance"
                stroke="#f472b6"
                strokeOpacity={visibleSeries.nonReg ? 1 : 0}
                dot={false}
                activeDot={visibleSeries.nonReg ? { r: 4 } : false}
                strokeWidth={2}
                tooltipType={visibleSeries.nonReg ? undefined : 'none'}
                isAnimationActive={false}
              />
              <Line
                yAxisId="left"
                type="monotone"
                dataKey="tfsa"
                name="TFSA Balance"
                stroke="#2dd4bf"
                strokeOpacity={visibleSeries.tfsa ? 1 : 0}
                dot={false}
                activeDot={visibleSeries.tfsa ? { r: 4 } : false}
                strokeWidth={2}
                tooltipType={visibleSeries.tfsa ? undefined : 'none'}
                isAnimationActive={false}
              />
              <Line
                yAxisId="left"
                type="monotone"
                dataKey="rrsp"
                name="RRSP Balance"
                stroke="#fb923c"
                strokeOpacity={visibleSeries.rrsp ? 1 : 0}
                dot={false}
                activeDot={visibleSeries.rrsp ? { r: 4 } : false}
                strokeWidth={2}
                tooltipType={visibleSeries.rrsp ? undefined : 'none'}
                isAnimationActive={false}
              />
              <Line
                yAxisId="right"
                type="monotone"
                dataKey="annualExpense"
                name="Annual Expense (incl. ad-hoc)"
                stroke="#f8fafc"
                strokeOpacity={visibleSeries.annualExpense ? 1 : 0}
                strokeDasharray="4 3"
                dot={false}
                activeDot={visibleSeries.annualExpense ? { r: 4 } : false}
                strokeWidth={1.75}
                tooltipType={visibleSeries.annualExpense ? undefined : 'none'}
                isAnimationActive={false}
              />
              {highlightedTx && (
                <ReferenceLine
                  yAxisId="left"
                  x={highlightedTx.clickedYm}
                  stroke="#34d399"
                  strokeDasharray="3 3"
                  strokeOpacity={0.8}
                />
              )}
            </ComposedChart>
          </ResponsiveContainer>
        </div>

        {/* Buy & Sell Transactions */}
        <div ref={txSectionRef} className="pt-3 border-t border-slate-800/80 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h5 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
              Buy, Sell &amp; Ad-Hoc Expense Transactions ({filteredTransactions.length}
              {filteredTransactions.length !== transactions.length
                ? ` / ${transactions.length}`
                : ''}
              )
            </h5>
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              <button
                type="button"
                onClick={() => toggleTxType('buy')}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium transition cursor-pointer ${
                  visibleTxTypes.buy
                    ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                    : 'bg-slate-900/50 border-slate-800 text-slate-500 opacity-50 line-through'
                }`}
              >
                <ArrowDownLeft className="w-3 h-3" />
                {buyCount} {buyCount === 1 ? 'Buy' : 'Buys'}
              </button>
              <button
                type="button"
                onClick={() => toggleTxType('sell')}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium transition cursor-pointer ${
                  visibleTxTypes.sell
                    ? 'bg-rose-500/15 border-rose-500/30 text-rose-300'
                    : 'bg-slate-900/50 border-slate-800 text-slate-500 opacity-50 line-through'
                }`}
              >
                <ArrowUpRight className="w-3 h-3" />
                {sellCount} {sellCount === 1 ? 'Sell' : 'Sells'}
              </button>
              {expenseSellCount > 0 && (
                <button
                  type="button"
                  onClick={() => toggleTxType('expense_sell')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium transition cursor-pointer ${
                    visibleTxTypes.expense_sell
                      ? 'bg-orange-500/15 border-orange-500/30 text-orange-300'
                      : 'bg-slate-900/50 border-slate-800 text-slate-500 opacity-50 line-through'
                  }`}
                >
                  <ArrowUpRight className="w-3 h-3" />
                  {expenseSellCount}{' '}
                  {expenseSellCount === 1 ? 'Expense Sell' : 'Expense Sells'}
                </button>
              )}
              {waitCount > 0 && (
                <button
                  type="button"
                  onClick={() => toggleTxType('wait')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium transition cursor-pointer ${
                    visibleTxTypes.wait
                      ? 'bg-amber-500/15 border-amber-500/30 text-amber-300'
                      : 'bg-slate-900/50 border-slate-800 text-slate-500 opacity-50 line-through'
                  }`}
                >
                  <Clock className="w-3 h-3" />
                  {waitCount} {waitCount === 1 ? 'Wait' : 'Waits'}
                </button>
              )}
              {withdrawalCount > 0 && (
                <button
                  type="button"
                  onClick={() => toggleTxType('withdrawal')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium transition cursor-pointer ${
                    visibleTxTypes.withdrawal
                      ? 'bg-sky-500/15 border-sky-500/30 text-sky-300'
                      : 'bg-slate-900/50 border-slate-800 text-slate-500 opacity-50 line-through'
                  }`}
                >
                  <Wallet className="w-3 h-3" />
                  {withdrawalCount} {withdrawalCount === 1 ? 'Withdrawal' : 'Withdrawals'}
                </button>
              )}
              {incomeCount > 0 && (
                <button
                  type="button"
                  onClick={() => toggleTxType('income')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium transition cursor-pointer ${
                    visibleTxTypes.income
                      ? 'bg-lime-500/15 border-lime-500/30 text-lime-300'
                      : 'bg-slate-900/50 border-slate-800 text-slate-500 opacity-50 line-through'
                  }`}
                >
                  <Coins className="w-3 h-3" />
                  {incomeCount} Income
                </button>
              )}
              {scheduledTransactionCount > 0 && (
                <button
                  type="button"
                  onClick={() => setShowScheduledTransactions((visible) => !visible)}
                  aria-pressed={showScheduledTransactions}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium transition cursor-pointer ${
                    showScheduledTransactions
                      ? 'bg-amber-500/15 border-amber-500/30 text-amber-300'
                      : 'bg-slate-900/50 border-slate-800 text-slate-500 opacity-50 line-through'
                  }`}
                >
                  {scheduledTransactionCount} Ad-hoc {scheduledTransactionCount === 1 ? 'Expense' : 'Expenses'}
                </button>
              )}
              {dividendCount > 0 && (
                <button
                  type="button"
                  onClick={() => toggleTxType('dividend')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium transition cursor-pointer ${
                    visibleTxTypes.dividend
                      ? 'bg-teal-500/15 border-teal-500/30 text-teal-300'
                      : 'bg-slate-900/50 border-slate-800 text-slate-500 opacity-50 line-through'
                  }`}
                >
                  <Coins className="w-3 h-3" />
                  {dividendCount} {dividendCount === 1 ? 'Dividend' : 'Dividends'}
                </button>
              )}
              {interestCount > 0 && (
                <button
                  type="button"
                  onClick={() => toggleTxType('interest')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium transition cursor-pointer ${
                    visibleTxTypes.interest
                      ? 'bg-cyan-500/15 border-cyan-500/30 text-cyan-300'
                      : 'bg-slate-900/50 border-slate-800 text-slate-500 opacity-50 line-through'
                  }`}
                >
                  <Coins className="w-3 h-3" />
                  {interestCount} Interest
                </button>
              )}
              {taxCount > 0 && (
                <button
                  type="button"
                  onClick={() => toggleTxType('tax')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium transition cursor-pointer ${
                    visibleTxTypes.tax
                      ? 'bg-indigo-500/15 border-indigo-500/30 text-indigo-300'
                      : 'bg-slate-900/50 border-slate-800 text-slate-500 opacity-50 line-through'
                  }`}
                >
                  <Receipt className="w-3 h-3" />
                  {taxCount} Tax
                </button>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] text-slate-500">
              Transactions are applied in simulation order. Each row shows the resulting equity, portfolio cash, and account balances.
            </p>
            {highlightedTx && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 border border-emerald-500/40 px-2.5 py-0.5 text-[11px] font-medium text-emerald-200">
                <span>
                  {highlightedTx.clickedYm === highlightedTx.matchedYm
                    ? `Showing ${highlightedTx.matchedYm}`
                    : `Closest to ${highlightedTx.clickedYm}: ${highlightedTx.matchedYm}`}
                </span>
                <button
                  type="button"
                  aria-label="Clear highlighted transactions"
                  onClick={() => setHighlightedTx(null)}
                  className="text-emerald-300 hover:text-white cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )}
          </div>

          {filteredTransactions.length === 0 ? (
            <p className="text-xs text-slate-500 py-2">
              {transactions.length === 0
                ? 'No transactions occurred under the current deployment and market-timing rules.'
                : 'No transactions match the selected type filters.'}
            </p>
          ) : (
            <div
              ref={txContainerRef}
              className="max-h-72 overflow-auto rounded-xl border border-slate-800 bg-slate-950/60"
              onScroll={() => hoveredTx && setHoveredTx(null)}
            >
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-slate-950 border-b border-slate-800 text-[11px] text-slate-400">
                  <tr>
                    <th className="py-2 px-3">Type</th>
                    <th className="py-2 px-3">Date</th>
                    <th className="py-2 px-3">Event / Rule</th>
                    <th className="py-2 px-3 text-right">
                      Amount ({realMode ? 'Real' : 'Nominal'})
                    </th>
                    <th className="py-2 px-3 text-right whitespace-nowrap">
                      Non-Reg ({realMode ? 'Real' : 'Nom'})
                    </th>
                    <th className="py-2 px-3 text-right whitespace-nowrap">TFSA</th>
                    <th className="py-2 px-3 text-right whitespace-nowrap">RRSP</th>
                    <th className="py-2 px-3 text-right whitespace-nowrap">Reserve</th>
                    <th className="py-2 px-3 text-right whitespace-nowrap">
                      Total ({realMode ? 'Real' : 'Nom'})
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60 tabular-nums">
                  {filteredTransactions.map((tx, idx) => {
                    const ndxClose =
                      nasdaqDailyByDate.get(tx.date) ?? nasdaqByYm.get(tx.ym)?.close ?? null;
                    const isBuy = tx.type === 'buy';
                    const isExpenseSell = tx.type === 'expense_sell';
                    const isTax = tx.type === 'tax';
                    const isWait = tx.type === 'wait';
                    const isWithdrawal = tx.type === 'withdrawal';
                    const isDividend = tx.type === 'dividend';
                    const isInterest = tx.type === 'interest';
                    const isIncome = tx.type === 'income';
                    const eqVal = realMode ? tx.equitiesReal : tx.equitiesNominal;
                    const cashVal = realMode ? tx.cashReal : tx.cashNominal;
                    const accts = tx.remainingAccounts;
                    const nonRegVal = accts
                      ? realMode
                        ? accts.nonRegReal
                        : accts.nonRegNominal
                      : undefined;
                    const tfsaVal = accts
                      ? realMode
                        ? accts.tfsaReal
                        : accts.tfsaNominal
                      : undefined;
                    const rrspVal = accts
                      ? realMode
                        ? accts.rrspReal
                        : accts.rrspNominal
                      : undefined;
                    const reserveVal = accts
                      ? realMode
                        ? accts.cashReserveReal
                        : accts.cashReserveNominal
                      : undefined;
                    const acbVal = accts
                      ? realMode
                        ? accts.nonRegAcbReal
                        : accts.nonRegAcbNominal
                      : undefined;
                    const totalMarketVal =
                      nonRegVal !== undefined &&
                      tfsaVal !== undefined &&
                      rrspVal !== undefined &&
                      reserveVal !== undefined
                        ? nonRegVal + tfsaVal + rrspVal + reserveVal
                        : eqVal + cashVal;
                    const showTooltip = (el: HTMLElement) => {
                      const rect = el.getBoundingClientRect();
                      setHoveredTx({
                        tx,
                        ndxClose,
                        x: rect.right + 8,
                        y: rect.top + rect.height / 2,
                      });
                    };
                    const acctLabelMap = {
                      non_reg: 'Non-Reg',
                      tfsa: 'TFSA',
                      rrsp: 'RRSP',
                      cash_reserve: '5-Yr Reserve',
                    } as const;
                    const isHighlighted = highlightedTx?.indices.has(idx) ?? false;
                    return (
                      <tr
                        key={`${tx.date}-${tx.type}-${idx}`}
                        ref={(el) => {
                          if (el) {
                            txRowRefs.current.set(idx, el);
                          } else {
                            txRowRefs.current.delete(idx);
                          }
                        }}
                        className={`group/txrow transition-colors ${
                          isHighlighted
                            ? 'bg-emerald-500/15 ring-1 ring-inset ring-emerald-400/50 hover:bg-emerald-500/20'
                            : 'hover:bg-slate-900/60'
                        }`}
                      >
                        <td className="py-2 px-3 align-top">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wide border ${
                              isBuy
                                ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
                                : isWait
                                  ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
                                  : isDividend
                                    ? 'bg-teal-500/15 border-teal-500/40 text-teal-300'
                                    : isInterest
                                      ? 'bg-cyan-500/15 border-cyan-500/40 text-cyan-300'
                                      : isIncome
                                        ? 'bg-lime-500/15 border-lime-500/40 text-lime-300'
                                        : isWithdrawal
                                      ? 'bg-sky-500/15 border-sky-500/40 text-sky-300'
                                      : isTax
                                        ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-300'
                                        : isExpenseSell
                                          ? 'bg-orange-500/15 border-orange-500/40 text-orange-300'
                                          : 'bg-rose-500/15 border-rose-500/40 text-rose-300'
                            }`}
                          >
                            {isBuy ? (
                              <ArrowDownLeft className="w-3 h-3" />
                            ) : isWait ? (
                              <Clock className="w-3 h-3" />
                            ) : isDividend || isInterest || isIncome ? (
                              <Coins className="w-3 h-3" />
                            ) : isWithdrawal ? (
                              <Wallet className="w-3 h-3" />
                            ) : isTax ? (
                              <Receipt className="w-3 h-3" />
                            ) : (
                              <ArrowUpRight className="w-3 h-3" />
                            )}
                            {isBuy
                              ? 'Buy'
                              : isWait
                                ? 'Wait'
                                : isDividend
                                  ? 'Dividend'
                                  : isInterest
                                    ? 'Interest'
                                    : isIncome
                                      ? 'Income'
                                      : isWithdrawal
                                    ? 'Withdraw'
                                    : isTax
                                      ? 'Tax'
                                      : isExpenseSell
                                        ? 'Exp Sell'
                                        : 'Sell'}
                          </span>
                        </td>
                        <td className="py-2 px-3 align-top font-medium text-slate-200 whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <span>{tx.date}</span>
                            <button
                              type="button"
                              aria-label={`Index closes on ${tx.date}`}
                              onMouseEnter={(e) => showTooltip(e.currentTarget)}
                              onMouseLeave={() => setHoveredTx(null)}
                              onFocus={(e) => showTooltip(e.currentTarget)}
                              onBlur={() => setHoveredTx(null)}
                              className="opacity-0 group-hover/txrow:opacity-100 focus:opacity-100 transition-opacity text-slate-400 hover:text-sky-300 focus:text-sky-300 focus:outline-none cursor-help"
                            >
                              <Info className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                        <td className="py-2 px-3 align-top text-slate-200">
                          <div className="flex flex-wrap items-center gap-1.5 font-medium">
                            <span>{tx.reason}</span>
                            {tx.commandSource === 'scheduled' && (
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[9px] uppercase tracking-wide ${
                                  isIncome
                                    ? 'border-lime-500/30 bg-lime-500/10 text-lime-300'
                                    : 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                                }`}
                              >
                                {isIncome ? 'Scheduled Income' : 'Ad-hoc Expense'}
                              </span>
                            )}
                          </div>
                          {tx.detail && (
                            <div className="text-[11px] text-slate-400">
                              {tx.detail}
                            </div>
                          )}
                          {tx.commandSource === 'scheduled' && tx.appliedDate && (
                            <div className="text-[10px] text-amber-300/80">
                              Applied in {params.simulationGranularity === 'daily' ? 'daily step' : 'monthly step'} {tx.appliedDate}
                            </div>
                          )}
                          {isWithdrawal && tx.withdrawalBreakdown && (
                            <div className="text-[11px] text-sky-200/90 mt-0.5">
                              From:{' '}
                              {tx.withdrawalBreakdown
                                .map((item) => {
                                  const gross = realMode ? item.grossReal : item.grossNominal;
                                  const net = realMode ? item.netReal : item.netNominal;
                                  const label = acctLabelMap[item.account];
                                  const taxAmt = gross - net;
                                  return taxAmt > 1
                                    ? `${label} ${formatCad(gross)} (net ${formatCad(net)}, tax ${formatCad(taxAmt)})`
                                    : `${label} ${formatCad(gross)}`;
                                })
                                .join(', ')}
                            </div>
                          )}
                          {isTax && tx.taxBreakdown && (
                            <div className="text-[11px] text-indigo-200/90 mt-0.5">
                              {[
                                (realMode
                                  ? tx.taxBreakdown.interestReal
                                  : tx.taxBreakdown.interestNominal) > 1
                                  ? `Interest ${formatCad(
                                      realMode
                                        ? tx.taxBreakdown.interestReal
                                        : tx.taxBreakdown.interestNominal,
                                    )}`
                                  : null,
                                (realMode
                                  ? tx.taxBreakdown.dividendsReal
                                  : tx.taxBreakdown.dividendsNominal) > 1
                                  ? `Dividends ${formatCad(
                                      realMode
                                        ? tx.taxBreakdown.dividendsReal
                                        : tx.taxBreakdown.dividendsNominal,
                                    )}`
                                  : null,
                                (realMode
                                  ? tx.taxBreakdown.realizedCapGainsReal
                                  : tx.taxBreakdown.realizedCapGainsNominal) > 1
                                  ? `Realized Cap Gains ${formatCad(
                                      realMode
                                        ? tx.taxBreakdown.realizedCapGainsReal
                                        : tx.taxBreakdown.realizedCapGainsNominal,
                                    )} (50% incl.)`
                                  : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </div>
                          )}
                        </td>
                        <td
                          className={`py-2 px-3 align-top text-right font-semibold whitespace-nowrap ${
                            isBuy
                              ? 'text-emerald-300'
                              : isWait
                                ? 'text-slate-500'
                                : isWithdrawal
                                  ? 'text-sky-300'
                                  : isTax
                                    ? 'text-indigo-300'
                                    : isExpenseSell
                                      ? 'text-orange-300'
                                      : 'text-rose-300'
                          }`}
                        >
                          {isWait
                            ? '—'
                            : formatCad(realMode ? tx.amountReal : tx.amountNominal)}
                        </td>
                        <td className="py-2 px-3 align-top text-right whitespace-nowrap">
                          <div className="text-pink-300">
                            {nonRegVal !== undefined ? formatCad(nonRegVal, true) : '—'}
                          </div>
                          {acbVal !== undefined && (
                            <div className="text-[10px] text-slate-400 mt-0.5">
                              ACB {formatCad(acbVal, true)}
                            </div>
                          )}
                        </td>
                        <td className="py-2 px-3 align-top text-right whitespace-nowrap text-teal-300">
                          {tfsaVal !== undefined ? formatCad(tfsaVal, true) : '—'}
                        </td>
                        <td className="py-2 px-3 align-top text-right whitespace-nowrap text-orange-300">
                          {rrspVal !== undefined ? formatCad(rrspVal, true) : '—'}
                        </td>
                        <td className="py-2 px-3 align-top text-right whitespace-nowrap text-sky-300">
                          {reserveVal !== undefined ? formatCad(reserveVal, true) : '—'}
                        </td>
                        <td className="py-2 px-3 align-top text-right whitespace-nowrap font-semibold text-slate-100">
                          {formatCad(totalMarketVal, true)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {hoveredTx && (
                <div
                  role="tooltip"
                  style={{
                    left: `${hoveredTx.x}px`,
                    top: `${hoveredTx.y}px`,
                    transform: 'translateY(-50%)',
                  }}
                  className="pointer-events-none fixed z-50 rounded-xl bg-slate-900 border border-slate-700 px-3 py-2 shadow-2xl text-[11px] text-slate-200 space-y-1 tabular-nums"
                >
                  <div className="font-semibold text-slate-300 border-b border-slate-800 pb-1">
                    {hoveredTx.tx.date}
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-slate-400">S&amp;P 500:</span>
                    <span className="font-semibold text-slate-100">
                      {hoveredTx.tx.sp500Close.toLocaleString('en-US', {
                        minimumFractionDigits: 2,
                        maximumFractionDigits: 2,
                      })}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-slate-400">NASDAQ:</span>
                    <span className="font-semibold text-purple-300">
                      {hoveredTx.ndxClose !== null
                        ? hoveredTx.ndxClose.toLocaleString('en-US', {
                            minimumFractionDigits: 2,
                            maximumFractionDigits: 2,
                          })
                        : '—'}
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Synchronized Drawdown & Spending Chart */}
      <section className="bg-slate-900/80 border border-slate-800 rounded-2xl p-5 space-y-3">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <TrendingDown className="w-4 h-4 text-rose-400" />
            <h4 className="text-sm font-semibold text-slate-100">
              Synchronized S&amp;P 500 &amp; NASDAQ Drawdown (%) &amp; Annualized Spending Rate
            </h4>
          </div>
          <p className="text-xs text-slate-400 leading-relaxed">
            <span className="font-medium text-slate-300">Drawdown</span> measures how far an index
            has fallen from its prior all-time high (ATH): <span className="text-slate-300">0%</span>{' '}
            means at a record peak, while <span className="text-slate-300">-30%</span> means 30%
            below its previous peak. This chart is synchronized with the Portfolio Balance graph
            above so you can see how market drops align with spending adjustments and buy/sell
            triggers.
          </p>
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-300 pt-0.5">
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block w-2.5 h-2.5 rounded-full bg-rose-500" />
              S&amp;P 500 Drawdown (Left Axis)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block w-2.5 h-2.5 rounded-full bg-purple-400" />
              NASDAQ Drawdown (Left Axis)
            </span>
            <span className="inline-flex items-center gap-1.5">
              <span className="inline-block w-2.5 h-2.5 rounded-full bg-sky-400" />
              Annualized Withdrawal (Right Axis)
            </span>
          </div>
        </div>

        <div className="h-56 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={chartData} syncId="replaySync">
              <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
              <XAxis dataKey="ym" stroke="#94a3b8" fontSize={11} minTickGap={30} />
              <YAxis
                yAxisId="left"
                stroke="#f43f5e"
                fontSize={11}
                domain={[-90, 5]}
                tickFormatter={(v: number) => `${v}%`}
              />
              <YAxis
                yAxisId="right"
                orientation="right"
                stroke="#38bdf8"
                fontSize={11}
                tickFormatter={(v: number) => formatCad(v, true)}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: '#0f172a',
                  borderColor: '#334155',
                  borderRadius: '0.75rem',
                  fontSize: '12px',
                }}
                labelFormatter={formatTooltipLabel}
                formatter={(val: number, name: string) => [
                  name.includes('Drawdown') ? `${val}%` : formatCad(val),
                  name,
                ]}
              />
              <Area
                yAxisId="left"
                type="monotone"
                dataKey="sp500DrawdownPct"
                name="S&P 500 Drawdown"
                stroke="#f43f5e"
                fill="#e11d48"
                fillOpacity={0.25}
              />
              <Line
                yAxisId="left"
                type="monotone"
                dataKey="nasdaqDrawdownPct"
                name="NASDAQ Drawdown"
                stroke="#c084fc"
                dot={false}
                strokeWidth={1.75}
                connectNulls={false}
              />
              <Line
                yAxisId="right"
                type="monotone"
                dataKey="annualWithdrawal"
                name="Annualized Withdrawal"
                stroke="#38bdf8"
                dot={false}
                strokeWidth={2}
              />
            </ComposedChart>
          </ResponsiveContainer>
        </div>
      </section>
    </div>
  );
}

interface StatPillProps {
  label: string;
  value: string;
  subtext?: string;
  tone: 'emerald' | 'rose' | 'sky' | 'amber' | 'slate';
}

function StatPill({ label, value, subtext, tone }: StatPillProps) {
  const textTone = {
    emerald: 'text-emerald-400',
    rose: 'text-rose-400',
    sky: 'text-sky-400',
    amber: 'text-amber-400',
    slate: 'text-slate-100',
  }[tone];

  return (
    <div className="bg-slate-900/80 border border-slate-800 rounded-xl p-3">
      <div className="text-[11px] text-slate-400">{label}</div>
      <div className={`text-sm font-bold mt-0.5 ${textTone}`}>{value}</div>
      {subtext && <div className="text-[10px] text-slate-400 mt-0.5">{subtext}</div>}
    </div>
  );
}
