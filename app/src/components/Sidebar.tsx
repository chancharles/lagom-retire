import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Copy,
  GripVertical,
  Info,
  RotateCcw,
} from 'lucide-react';
import {
  FEDERAL_BPA,
  FEDERAL_BRACKETS,
  PROVINCE_CODES,
  PROVINCE_LABELS,
  PROVINCIAL_TAX_CONFIG,
  formatBracketLines,
} from '../engine/canadianTax';
import { parseModelJson, serializeModelJson } from '../engine/modelJson';
import {
  getDrawdownExitTotalTranches,
  getStartingInvestableCad,
  isCashStartStrategy,
} from '../engine/simulator';
import {
  CASH_RESERVE_MODE_DOCS,
  DEPLOYMENT_STRATEGY_DOCS,
  MARKET_TIMING_STRATEGY_DOCS,
  REBALANCE_MODE_DOCS,
  WITHDRAWAL_STRATEGY_DOCS,
} from '../engine/strategyDocs';
import type {
  AccountType,
  AthTriggerIndex,
  CashReserveMode,
  DeploymentStrategy,
  DrawdownReference,
  FilingStatus,
  MarketTimingStrategy,
  ProvinceCode,
  RebalanceMode,
  ScheduledEventFrequency,
  ScheduledEventKind,
  SimulationGranularity,
  SimulationParams,
  ScheduledExpenseCommand,
  WithdrawalStrategy,
} from '../engine/types';
import { formatCad, formatPct } from '../utils/format';
import { RangeSlider } from './RangeSlider';

interface SidebarProps {
  params: SimulationParams;
  scheduledExpenses: ScheduledExpenseCommand[];
  onChangeScheduledExpenses: (commands: ScheduledExpenseCommand[]) => void;
  selectedStartYm?: string;
  onSelectStartYm?: (ym: string) => void;
  onChange: (next: SimulationParams) => void;
  onReset: () => void;
}

const ACCOUNT_META: Record<
  AccountType,
  { label: string; taxNote: string; badge: string }
> = {
  non_reg: {
    label: 'Non-Registered',
    taxNote: '50% capital gains inclusion on unrealized gain above ACB',
    badge: '50% cap gains',
  },
  rrsp: {
    label: 'RRSP / RRIF',
    taxNote: '100% taxable ordinary income at marginal brackets',
    badge: '100% income',
  },
  tfsa: {
    label: 'TFSA',
    taxNote: 'Tax-free withdrawals (0%)',
    badge: '0% tax',
  },
};

function formatStepFrequency(months: number): string {
  if (months === 1) return 'Every 1 mo (Monthly)';
  if (months === 3) return 'Every 3 mos (Quarterly)';
  if (months === 6) return 'Every 6 mos (Semi-Annual)';
  if (months === 12) return 'Every 12 mos (Annual)';
  return `Every ${months} mos`;
}

export function Sidebar({
  params,
  scheduledExpenses,
  onChangeScheduledExpenses,
  selectedStartYm,
  onSelectStartYm,
  onChange,
  onReset,
}: SidebarProps) {
  const investableCad = getStartingInvestableCad(params);
  const totalWealthCad = investableCad + params.cashReserveCad;
  const activeWithdrawalDoc = WITHDRAWAL_STRATEGY_DOCS[params.withdrawalStrategy];
  const activeReserveDoc = CASH_RESERVE_MODE_DOCS[params.cashReserveMode];
  const activeRebalanceDoc = REBALANCE_MODE_DOCS[params.rebalanceMode];
  const activeDeploymentDoc = DEPLOYMENT_STRATEGY_DOCS[params.deploymentStrategy];
  const activeMarketTimingDoc = MARKET_TIMING_STRATEGY_DOCS[params.marketTimingStrategy];
  const isDipBuyAthSell = params.marketTimingStrategy === 'dip_buy_ath_sell';

  const [openSections, setOpenSections] = useState({
    portfolioAssumptions: false,
    granularity: false,
    accounts: false,
    spending: false,
    allocation: false,
    deployment: true,
    marketTiming: true,
    drawdown: true,
    scheduledExpenses: true,
  });

  const [draggedAccount, setDraggedAccount] = useState<AccountType | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);
  const [showImportPanel, setShowImportPanel] = useState(false);
  const [importText, setImportText] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [importSuccess, setImportSuccess] = useState<string | null>(null);
  const [eventKind, setEventKind] = useState<ScheduledEventKind>('expense');
  const [eventFrequency, setEventFrequency] = useState<ScheduledEventFrequency>('one_time');
  const [expenseYears, setExpenseYears] = useState('1');
  const [intervalMonths, setIntervalMonths] = useState('12');
  const [startYear, setStartYear] = useState('1');
  const [endYear, setEndYear] = useState(String(params.horizonYears));
  const [expenseDescription, setExpenseDescription] = useState('');
  const [expenseAmount, setExpenseAmount] = useState('');
  const addScheduledExpense = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const amountReal = Number(expenseAmount);
    const description = expenseDescription.trim();
    if (!description || !Number.isFinite(amountReal) || amountReal <= 0) return;
    const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;

    if (eventFrequency === 'periodic') {
      const interval = Math.round(Number(intervalMonths));
      const start = Math.round(Number(startYear));
      const end = Math.round(Number(endYear));
      if (
        !Number.isFinite(interval) ||
        interval < 1 ||
        !Number.isFinite(start) ||
        start < 1 ||
        !Number.isFinite(end) ||
        end < start ||
        end > params.horizonYears
      ) {
        return;
      }
      onChangeScheduledExpenses([
        ...scheduledExpenses,
        {
          id,
          kind: eventKind,
          frequency: 'periodic',
          intervalMonths: interval,
          startYear: start,
          endYear: end,
          description,
          amountReal,
        },
      ]);
    } else {
      const yearsAfterStart = Number(expenseYears);
      if (!Number.isFinite(yearsAfterStart) || yearsAfterStart < 0) return;
      onChangeScheduledExpenses([
        ...scheduledExpenses,
        {
          id,
          kind: eventKind,
          frequency: 'one_time',
          yearsAfterStart,
          description,
          amountReal,
        },
      ]);
    }
    setExpenseDescription('');
    setExpenseAmount('');
  };

  const handleExportJson = async () => {
    const json = serializeModelJson(params, selectedStartYm);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(json);
      } else {
        const ta = document.createElement('textarea');
        ta.value = json;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopiedJson(true);
      window.setTimeout(() => setCopiedJson(false), 2000);
    } catch {
      setShowImportPanel(true);
      setImportText(json);
      setImportError('Clipboard write blocked — copy the JSON below manually.');
    }
  };

  const applyImportedJson = (rawText: string) => {
    try {
      const parsed = parseModelJson(rawText, params);
      onChange(parsed.params);
      if (parsed.selectedStartYm && onSelectStartYm) {
        onSelectStartYm(parsed.selectedStartYm);
      }
      setImportError(null);
      setImportSuccess('Model parameters imported.');
      setShowImportPanel(false);
      setImportText('');
      window.setTimeout(() => setImportSuccess(null), 2500);
    } catch (err) {
      setImportSuccess(null);
      setImportError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      setImportText(text);
      if (text.trim()) {
        applyImportedJson(text);
      } else {
        setImportError('Clipboard is empty.');
      }
    } catch {
      setImportError('Clipboard read blocked — paste JSON into the box below.');
    }
  };

  const toggleSection = (key: keyof typeof openSections) => {
    setOpenSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const update = <K extends keyof SimulationParams>(
    key: K,
    value: SimulationParams[K],
  ) => {
    onChange({ ...params, [key]: value });
  };

  return (
    <aside className="w-full lg:w-88 shrink-0 bg-slate-900/90 border border-slate-800 rounded-2xl p-4 space-y-5 h-fit">
      <div className="border-b border-slate-800 pb-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-200">
              Simulation Controls
            </h2>
            <p className="text-xs text-slate-400">
              Investable: {formatCad(investableCad, true)} + Reserve:{' '}
              {formatCad(params.cashReserveCad, true)}
            </p>
          </div>
          <button
            type="button"
            onClick={onReset}
            className="inline-flex items-center gap-1 text-xs px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 transition cursor-pointer"
            title="Resets to defaults and removes all locally stored data in this browser"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            Reset
          </button>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleExportJson}
            className="flex-1 inline-flex items-center justify-center gap-1.5 text-[11px] font-medium px-2.5 py-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700/80 text-slate-200 transition cursor-pointer"
            title="Copy current model parameters as JSON to clipboard"
          >
            {copiedJson ? (
              <>
                <Check className="w-3.5 h-3.5 text-emerald-400" />
                <span className="text-emerald-300">Copied JSON</span>
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5 text-sky-400" />
                <span>Export JSON</span>
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => {
              setShowImportPanel((prev) => !prev);
              setImportError(null);
            }}
            className="flex-1 inline-flex items-center justify-center gap-1.5 text-[11px] font-medium px-2.5 py-1.5 rounded-lg bg-slate-950 hover:bg-slate-800 border border-slate-700/80 text-slate-200 transition cursor-pointer"
            title="Import model parameters from JSON"
          >
            <ClipboardPaste className="w-3.5 h-3.5 text-violet-400" />
            <span>Import JSON</span>
          </button>
        </div>

        {importSuccess && (
          <div className="text-[11px] text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded-lg px-2.5 py-1.5">
            {importSuccess}
          </div>
        )}

        {showImportPanel && (
          <div className="rounded-xl bg-slate-950/90 border border-slate-700 p-2.5 space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-slate-300">
                Paste Model JSON
              </span>
              <button
                type="button"
                onClick={handlePasteFromClipboard}
                className="inline-flex items-center gap-1 text-[11px] px-2 py-1 rounded bg-violet-600/20 hover:bg-violet-600/30 border border-violet-500/40 text-violet-200 transition cursor-pointer"
              >
                <ClipboardPaste className="w-3 h-3" />
                Paste Clipboard
              </button>
            </div>
            <textarea
              value={importText}
              onChange={(e) => {
                setImportText(e.target.value);
                setImportError(null);
              }}
              rows={5}
              placeholder='{"selectedStartYm": "2007-10", "params": { ... }}'
              className="w-full rounded-lg bg-slate-900 border border-slate-700 p-2 text-[11px] font-mono text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-emerald-500"
            />
            {importError && (
              <p className="text-[11px] text-rose-300 leading-snug">{importError}</p>
            )}
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setShowImportPanel(false);
                  setImportError(null);
                }}
                className="px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!importText.trim()}
                onClick={() => applyImportedJson(importText)}
                className="px-2.5 py-1 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-[11px] font-semibold cursor-pointer disabled:cursor-not-allowed"
              >
                Apply JSON
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Top-Level: Portfolio & Assumptions */}
      <CollapsibleSection
        title="Portfolio & Assumptions"
        badge={`${formatCad(totalWealthCad, true)} · ${params.horizonYears}y · ${formatCad(params.annualSpendingCad, true)}/yr`}
        isOpen={openSections.portfolioAssumptions}
        onToggle={() => toggleSection('portfolioAssumptions')}
        withBorder={false}
      >
        <div className="pl-2.5 border-l border-slate-800/80 space-y-3">
          {/* 0. Profile & Settings (collapsed by default) */}
          <CollapsibleSection
            title="Profile & Settings"
            badge={`${params.province} · ${params.filingStatus === 'couple' ? 'Couple' : 'Single'}`}
            isOpen={openSections.granularity}
            onToggle={() => toggleSection('granularity')}
            withBorder={false}
          >
        <div className="space-y-1">
          <span className="text-[11px] text-slate-400 block">Simulation Granularity</span>
          <div className="grid grid-cols-2 rounded-lg bg-slate-950 border border-slate-700 p-0.5 text-xs">
            {(['monthly', 'daily'] as SimulationGranularity[]).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => update('simulationGranularity', mode)}
                className={`py-1.5 rounded-md font-medium capitalize transition cursor-pointer ${
                  params.simulationGranularity === mode
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {mode === 'monthly' ? 'By Month' : 'By Day'}
              </button>
            ))}
          </div>
          <p className="text-[11px] text-slate-400 leading-snug">
            {params.simulationGranularity === 'daily'
              ? 'Evaluates market-timing triggers, drawdowns, and threshold rebalancing on every trading day.'
              : 'Evaluates market-timing triggers and drawdowns at each month-end close.'}
          </p>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          {(() => {
            const provCfg = PROVINCIAL_TAX_CONFIG[params.province];
            const provLines = formatBracketLines(provCfg.brackets);
            const fedLines = formatBracketLines(FEDERAL_BRACKETS);
            const summaryTitle = `${provCfg.label}: ${provLines.map((l) => `${l.range} (${l.ratePct})`).join(', ')}`;
            return (
              <div className="space-y-1">
                <div className="flex items-center gap-1">
                  <span className="text-[11px] text-slate-400 truncate">Province</span>
                  <div className="relative group/tax inline-flex items-center">
                    <button
                      type="button"
                      className="text-slate-400 hover:text-emerald-300 focus:text-emerald-300 focus:outline-none cursor-help"
                      aria-label={`Show ${provCfg.label} and Federal tax brackets`}
                    >
                      <Info className="w-3.5 h-3.5" />
                    </button>
                    <div
                      role="tooltip"
                      className="pointer-events-none opacity-0 group-hover/tax:opacity-100 group-focus-within/tax:opacity-100 transition-opacity duration-150 fixed sm:absolute left-0 top-full mt-1.5 z-50 w-72 rounded-xl bg-slate-900 border border-slate-700 p-3 shadow-2xl text-[11px] text-slate-200 space-y-2"
                    >
                      <div>
                        <div className="font-semibold text-emerald-300 flex justify-between">
                          <span>{provCfg.label} Brackets</span>
                          <span className="text-slate-400 font-normal">
                            BPA ${provCfg.bpa.toLocaleString('en-CA')}
                          </span>
                        </div>
                        <div className="mt-1 space-y-0.5 tabular-nums">
                          {provLines.map((line) => (
                            <div key={line.range} className="flex justify-between text-slate-300">
                              <span>{line.range}</span>
                              <span className="font-semibold text-slate-100">{line.ratePct}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                      <div className="pt-1.5 border-t border-slate-800">
                        <div className="font-semibold text-sky-300 flex justify-between">
                          <span>Federal Brackets</span>
                          <span className="text-slate-400 font-normal">
                            BPA ${FEDERAL_BPA.toLocaleString('en-CA')}
                          </span>
                        </div>
                        <div className="mt-1 space-y-0.5 tabular-nums">
                          {fedLines.map((line) => (
                            <div key={line.range} className="flex justify-between text-slate-300">
                              <span>{line.range}</span>
                              <span className="font-semibold text-slate-100">{line.ratePct}</span>
                            </div>
                          ))}
                        </div>
                        {provCfg.federalAbatement && (
                          <div className="mt-1 text-[10px] text-amber-300">
                            Includes {(provCfg.federalAbatement * 100).toFixed(1)}% Quebec federal tax abatement.
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
                <select
                  value={params.province}
                  title={summaryTitle}
                  onChange={(e) => update('province', e.target.value as ProvinceCode)}
                  className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
                >
                  {PROVINCE_CODES.map((code) => (
                    <option key={code} value={code}>
                      {code} — {PROVINCE_LABELS[code]}
                    </option>
                  ))}
                </select>
              </div>
            );
          })()}
          <div className="space-y-1">
            <div className="flex items-center gap-1">
              <span className="text-[11px] text-slate-400 truncate">Filing Status</span>
              <div className="relative group/filing inline-flex items-center">
                <button
                  type="button"
                  className="text-slate-400 hover:text-emerald-300 focus:text-emerald-300 focus:outline-none cursor-help"
                  aria-label="About Single vs Couple Filing Status"
                >
                  <Info className="w-3.5 h-3.5" />
                </button>
                <div
                  role="tooltip"
                  className="pointer-events-none opacity-0 group-hover/filing:opacity-100 group-focus-within/filing:opacity-100 transition-opacity duration-150 fixed sm:absolute right-0 sm:left-auto top-full mt-1.5 z-50 w-72 rounded-xl bg-slate-900 border border-slate-700 p-3 shadow-2xl text-[11px] text-slate-200 space-y-1.5 leading-relaxed"
                >
                  <div className="font-semibold text-emerald-300">
                    Single vs. Couple Tax Filing
                  </div>
                  <p>
                    <strong className="text-slate-100">Single:</strong> Annual taxable income
                    (withdrawals, CPP/OAS, pension, Non-Reg income) is taxed on one
                    individual&apos;s Federal + Provincial brackets and Basic Personal Amount (BPA).
                  </p>
                  <p>
                    <strong className="text-slate-100">Couple:</strong> Annual taxable income is
                    split 50/50 between two spouses, effectively doubling the BPA and bracket
                    thresholds.
                  </p>
                  <p className="text-[10px] text-slate-400 pt-1 border-t border-slate-800">
                    Note: After-Tax Ending Wealth always uses a Single final return (modeling
                    Canadian spousal rollover on first death).
                  </p>
                </div>
              </div>
            </div>
            <div className="grid grid-cols-2 rounded-lg bg-slate-950 border border-slate-700 p-0.5 text-[11px]">
              {(['single', 'couple'] as FilingStatus[]).map((status) => (
                <button
                  key={status}
                  type="button"
                  onClick={() => update('filingStatus', status)}
                  className={`py-0.5 rounded font-medium capitalize transition cursor-pointer ${
                    params.filingStatus === status
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {status === 'single' ? 'Single' : 'Couple'}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="space-y-1">
          <div className="flex items-center gap-1">
            <span className="text-[11px] text-slate-400">Ending Wealth</span>
            <div className="relative group/estate inline-flex items-center">
              <button
                type="button"
                className="text-slate-400 hover:text-emerald-300 focus:text-emerald-300 focus:outline-none cursor-help"
                aria-label="About Pre-Tax vs After-Tax Ending Wealth"
              >
                <Info className="w-3.5 h-3.5" />
              </button>
              <div
                role="tooltip"
                className="pointer-events-none opacity-0 group-hover/estate:opacity-100 group-focus-within/estate:opacity-100 transition-opacity duration-150 fixed sm:absolute left-0 top-full mt-1.5 z-50 w-72 rounded-xl bg-slate-900 border border-slate-700 p-3 shadow-2xl text-[11px] text-slate-200 space-y-1.5 leading-relaxed"
              >
                <div className="font-semibold text-sky-300">
                  Pre-Tax vs. After-Tax (Est. Estate)
                </div>
                <p>
                  <strong className="text-slate-100">Pre-Tax:</strong> Raw ending portfolio
                  balance before terminal taxes.
                </p>
                <p>
                  <strong className="text-slate-100">After-Tax (Estate):</strong> Estimates
                  Canadian deemed-disposition tax on a Single final return at runway end:
                  TFSA &amp; Cash Reserve at <strong className="text-slate-100">0%</strong>,
                  RRSP/RRIF at <strong className="text-slate-100">100%</strong>, and Non-Reg
                  unrealized gain above ACB at{' '}
                  <strong className="text-slate-100">50%</strong> (excludes probate fees).
                </p>
              </div>
            </div>
          </div>
          <div className="grid grid-cols-2 rounded-lg bg-slate-950 border border-slate-700 p-0.5 text-[11px]">
            {(
              [
                { value: false, label: 'Pre-Tax' },
                { value: true, label: 'After-Tax (Estate)' },
              ] as const
            ).map((opt) => (
              <button
                key={String(opt.value)}
                type="button"
                onClick={() => update('endingWealthAfterTax', opt.value)}
                className={`py-1 rounded font-medium transition cursor-pointer ${
                  params.endingWealthAfterTax === opt.value
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <NumberField
          label="USD / CAD FX"
          value={params.fxUsdToCad}
          step={0.02}
          max={2.0}
          onChange={(v) => update('fxUsdToCad', v)}
        />

        <div className="space-y-1">
          <SliderField
            label="Tight Balance Threshold"
            display={`${Math.round(params.tightThresholdPct * 100)}% of start`}
            min={0.1}
            max={0.9}
            step={0.05}
            value={params.tightThresholdPct}
            onChange={(v) => update('tightThresholdPct', v)}
          />
          <p className="text-[10px] text-slate-400 leading-snug">
            Cohorts dipping below this % of starting real wealth are marked Tight (changing resets Find Best Strategy).
          </p>
        </div>

        <div className="space-y-1">
          <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              checked={params.includePartialHorizon}
              onChange={(e) => update('includePartialHorizon', e.target.checked)}
              className="accent-emerald-500"
            />
            Include partial-horizon eras
          </label>
          <p className="text-[10px] text-slate-400 leading-snug">
            When on, recent start years with less than the full horizon of data count toward all
            survival and tightness stats, the heatmap, and Find Best Strategy (changing resets Find
            Best Strategy).
          </p>
        </div>

        <div className="rounded-xl bg-slate-950/75 border border-slate-800 p-2.5 text-[11px] space-y-1.5 text-slate-300 leading-relaxed">
          <div>
            <span className="font-semibold text-emerald-300">Canadian Tax Brackets:</span>{' '}
            Uses Federal + {PROVINCE_LABELS[params.province]} progressive brackets (indexed to inflation, including Basic Personal Amount{params.province === 'QC' ? ' & 16.5% QC abatement' : ''}).{' '}
            <strong className="text-slate-200">Couple</strong> splits taxable income 50/50. Income stacks YTD across each 12-month year.
          </div>
        </div>
      </CollapsibleSection>

      {/* 1. Accounts */}
      <CollapsibleSection
        title="Accounts & Income"
        badge={`${formatCad(totalWealthCad, true)} · ${Math.round(params.currentEquityPct * 100)}/${Math.round((1 - params.currentEquityPct) * 100)} Eq/Cash`}
        isOpen={openSections.accounts}
        onToggle={() => toggleSection('accounts')}
      >
        <div className="grid grid-cols-2 gap-2.5">
          <NumberField
            label="Non-Reg CAD"
            value={params.nonRegCad}
            step={50_000}
            onChange={(v) => update('nonRegCad', v)}
          />
          <NumberField
            label="Non-Reg USD"
            value={params.nonRegUsd}
            step={50_000}
            onChange={(v) => update('nonRegUsd', v)}
          />
          <NumberField
            label="TFSA (CAD)"
            value={params.tfsaCad}
            step={10_000}
            onChange={(v) => update('tfsaCad', v)}
          />
          <NumberField
            label="RRSP (CAD)"
            value={params.rrspCad}
            step={10_000}
            onChange={(v) => update('rrspCad', v)}
          />
        </div>
        <NumberField
          label="5-Yr Cash Reserve"
          value={params.cashReserveCad}
          step={25_000}
          onChange={(v) => update('cashReserveCad', v)}
        />

        <SliderField
          label="Current Allocation (Equity / Cash)"
          display={`${Math.round(params.currentEquityPct * 100)}% Eq / ${Math.round((1 - params.currentEquityPct) * 100)}% Cash`}
          min={0}
          max={1}
          step={0.05}
          value={params.currentEquityPct}
          onChange={(v) => update('currentEquityPct', v)}
        />

        {(() => {
          const cashStartLocked = isCashStartStrategy(params);
          return (
            <div className="space-y-1">
              <NumberField
                label="Non-Reg Unrealized Gain (%)"
                value={
                  cashStartLocked
                    ? 0
                    : Number((params.nonRegUnrealizedGainPct * 100).toFixed(0))
                }
                max={100}
                step={5}
                disabled={cashStartLocked}
                onChange={(v) =>
                  update(
                    'nonRegUnrealizedGainPct',
                    Math.max(0, Math.min(1, v / 100)),
                  )
                }
              />
              <p className="text-[10px] text-slate-400 leading-snug">
                {cashStartLocked
                  ? 'Locked to 0% because Current Allocation is 0% equity (starting from cash).'
                  : '0% if starting from cash; higher if holding appreciated stocks.'}
              </p>
            </div>
          );
        })()}


        <div className="grid grid-cols-2 gap-2.5">
          <NumberField
            label="CPP/OAS (CAD/yr)"
            value={params.cppOasAnnualCad}
            max={50_000}
            step={2_000}
            onChange={(v) => update('cppOasAnnualCad', v)}
          />
          <NumberField
            label="CPP/OAS Start Yr"
            value={params.cppOasStartYear}
            max={35}
            step={1}
            onChange={(v) => update('cppOasStartYear', v)}
          />
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div className="space-y-1">
            <div className="flex items-center gap-1">
              <span className="text-[11px] text-slate-400 truncate">Other Income (CAD/yr)</span>
              <div className="relative group/otherinc inline-flex items-center">
                <button
                  type="button"
                  className="text-slate-400 hover:text-emerald-300 focus:text-emerald-300 focus:outline-none cursor-help"
                  aria-label="About Other Income (DB / Company Pension)"
                >
                  <Info className="w-3.5 h-3.5" />
                </button>
                <div
                  role="tooltip"
                  className="pointer-events-none opacity-0 group-hover/otherinc:opacity-100 group-focus-within/otherinc:opacity-100 transition-opacity duration-150 fixed sm:absolute left-0 top-full mt-1.5 z-50 w-72 rounded-xl bg-slate-900 border border-slate-700 p-3 shadow-2xl text-[11px] text-slate-200 leading-relaxed"
                >
                  <div className="font-semibold text-sky-300 mb-1">
                    Defined Benefit / Company Pension
                  </div>
                  Enter annual pension or other guaranteed income in today&apos;s CAD. It is{' '}
                  <strong className="text-slate-100">indexed to inflation</strong> each year,
                  treated as <strong className="text-slate-100">100% taxable ordinary income</strong>{' '}
                  (fills bottom tax brackets first; split 50/50 for Couple), and subtracted from
                  expenses starting in the selected year.
                </div>
              </div>
            </div>
            <NumberField
              label=""
              value={params.otherIncomeAnnualCad}
              max={200_000}
              step={2_000}
              onChange={(v) => update('otherIncomeAnnualCad', v)}
            />
          </div>
          <NumberField
            label="Other Income Start Yr"
            value={params.otherIncomeStartYear}
            max={35}
            step={1}
            onChange={(v) => update('otherIncomeStartYear', v)}
          />
        </div>

        <div className="rounded-xl bg-slate-950/75 border border-slate-800 p-2.5 text-[11px] space-y-1.5 text-slate-300 leading-relaxed">
          <div>
            <span className="font-semibold text-amber-300">Account Tax Rules:</span>{' '}
            Non-Reg gains above starting cost basis are taxed at 50% inclusion on withdrawal;{' '}
            <strong className="text-slate-200">RRSP</strong> is 100% taxable income;{' '}
            <strong className="text-slate-200">TFSA</strong> is 0%.
          </div>
          <div>
            <span className="font-semibold text-sky-300">CPP/OAS &amp; Other Income:</span>{' '}
            Annual government &amp; DB/company pension income in today&apos;s CAD, indexed to inflation, 100% taxable (fills bottom brackets first), and subtracted from expenses starting in each selected year.
          </div>
        </div>

      </CollapsibleSection>

      {/* 2. Runway, Spending & Inflation */}
      <CollapsibleSection
        title="Spending & Runway"
        badge={`${params.horizonYears}y · ${formatCad(params.annualSpendingCad, true)} · ${formatPct(params.inflationRate, 1)}`}
        isOpen={openSections.spending}
        onToggle={() => toggleSection('spending')}
      >
        <SliderField
          label="Annual Expenses (Today's CAD)"
          display={formatCad(params.annualSpendingCad)}
          min={0}
          max={150_000}
          step={2_500}
          value={params.annualSpendingCad}
          onChange={(v) => update('annualSpendingCad', v)}
        />
        <SliderField
          label="Annual Inflation Rate"
          display={formatPct(params.inflationRate, 1)}
          min={0.01}
          max={0.08}
          step={0.005}
          value={params.inflationRate}
          onChange={(v) => update('inflationRate', v)}
        />
        <NumberField
          label="Runway (Years)"
          value={params.horizonYears}
          max={60}
          step={5}
          onChange={(v) => update('horizonYears', v)}
        />
      </CollapsibleSection>

      {/* 3. Asset Allocation & Return Assumptions */}
      <CollapsibleSection
        title="Allocation & Return Modeling"
        badge={`Cash ${(params.cashYield * 100).toFixed(1)}% · MER ${(params.mer * 100).toFixed(2)}%`}
        isOpen={openSections.allocation}
        onToggle={() => toggleSection('allocation')}
      >
        <div className="rounded-lg bg-amber-500/10 border border-amber-500/30 p-2.5 text-[11px] text-amber-200 flex gap-2 items-start">
          <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-400" />
          <span>
            <strong>Price-Only Index Caveat:</strong> <code>data/sp500.json</code> (<code>^GSPC</code>) and <code>data/nasdaq.json</code> (<code>^IXIC</code>) are price-only (exclude dividends). Add an annual dividend yield below to model total equity returns. NASDAQ blend applies from 1971-02 onward.
          </span>
        </div>

        <SliderField
          label="S&P 500 Dividend Yield"
          display={formatPct(params.dividendYield, 2)}
          min={0}
          max={0.05}
          step={0.002}
          value={params.dividendYield}
          onChange={(v) => update('dividendYield', v)}
        />

        <SliderField
          label="NASDAQ Dividend Yield"
          display={formatPct(params.nasdaqDividendYield, 2)}
          min={0}
          max={0.05}
          step={0.002}
          value={params.nasdaqDividendYield}
          onChange={(v) => update('nasdaqDividendYield', v)}
        />
        <div className="grid grid-cols-2 gap-2">
          <NumberField
            label="Cash %"
            value={Number((params.cashYield * 100).toFixed(1))}
            max={10}
            step={0.5}
            onChange={(v) => update('cashYield', v / 100)}
          />
          <NumberField
            label="MER %"
            value={Number((params.mer * 100).toFixed(2))}
            max={2}
            step={0.05}
            onChange={(v) => update('mer', v / 100)}
          />
        </div>

        <div className="rounded-xl bg-slate-950/75 border border-slate-800 p-2.5 text-[11px] space-y-1.5 text-slate-300 leading-relaxed">
          <div>
            <span className="font-semibold text-amber-300">Cash %:</span>{' '}
            Annual nominal yield earned on both Portfolio Cash (non-equity sleeve) and the 5-Yr Cash Reserve (no MER deducted).
          </div>
          <div>
            <span className="font-semibold text-emerald-300">MER %:</span>{' '}
            Annual Management Expense Ratio deducted continuously (<code className="text-slate-200">MER / 12</code> per month) from the Equity sleeve.
          </div>
        </div>
      </CollapsibleSection>
        </div>
      </CollapsibleSection>

      {/* 4. Deployment Strategy */}
      <CollapsibleSection
        title="Deployment Strategy"
        badge={`${Math.round(params.currentEquityPct * 100)}% → ${Math.round(params.equityTargetPct * 100)}%`}
        isOpen={openSections.deployment}
        onToggle={() => toggleSection('deployment')}
      >
        <SliderField
          label="Target Equity Allocation"
          display={`${Math.round(params.equityTargetPct * 100)}% Eq / ${Math.round((1 - params.equityTargetPct) * 100)}% Cash`}
          min={0}
          max={1}
          step={0.05}
          value={params.equityTargetPct}
          onChange={(v) => update('equityTargetPct', v)}
        />

        <SliderField
          label="Equity Index Split"
          display={`${Math.round((1 - params.nasdaqEquityPct) * 100)}% S&P / ${Math.round(params.nasdaqEquityPct * 100)}% NDX`}
          min={0}
          max={1}
          step={0.05}
          value={params.nasdaqEquityPct}
          onChange={(v) => update('nasdaqEquityPct', v)}
        />

        <div className="space-y-1">
          <label className="block space-y-1">
            <span className="text-xs text-slate-300">Rebalance</span>
            <select
              value={params.rebalanceMode}
              disabled={params.equityTargetPct >= 1}
              onChange={(e) =>
                update('rebalanceMode', e.target.value as RebalanceMode)
              }
              className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <option value="annual">Annual</option>
              <option value="threshold">5% Drift Band</option>
              <option value="none">None</option>
            </select>
          </label>
          {params.equityTargetPct >= 1 ? (
            <p className="text-[11px] text-amber-300/90 leading-snug">
              Disabled at 100% Equity (no cash sleeve to rebalance).
            </p>
          ) : (
            <div className="rounded-xl bg-slate-950/75 border border-slate-800 p-2.5 text-[11px] space-y-1">
              <div className="font-semibold text-amber-300">
                Rebalance ({activeRebalanceDoc.title}):
              </div>
              <p className="text-slate-300 leading-relaxed">
                {activeRebalanceDoc.summary}
              </p>
            </div>
          )}
        </div>

        <label className="block space-y-1">
          <span className="text-xs text-slate-300">Capital Deployment</span>
          <select
            value={params.deploymentStrategy}
            disabled={isDipBuyAthSell}
            onChange={(e) =>
              update('deploymentStrategy', e.target.value as DeploymentStrategy)
            }
            className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <option value="lump_sum">
              {params.initialWaitMonths === 0
                ? 'Lump Sum to Target Allocation (Day 1)'
                : `Lump Sum to Target Allocation (Month ${params.initialWaitMonths})`}
            </option>
            <option value="all_cash">Hold Current Allocation (Stay Put)</option>
            <option value="dca">Time-Based DCA to Target Allocation</option>
            <option value="drawdown_tranches">
              DCA + Dip Acceleration to Target Allocation
            </option>
          </select>
          {isDipBuyAthSell && (
            <p className="text-[11px] text-amber-300/90 leading-snug">
              Entry timing is controlled by the active Dip Buy (-15/-30/-40%) → ATH Sell (+15/+30/+40%) rule.
            </p>
          )}
        </label>

        {!isDipBuyAthSell && params.deploymentStrategy !== 'all_cash' && (
          <SliderField
            label="Initial Wait Before First Allocation"
            display={
              params.initialWaitMonths === 0
                ? '0 mos (Day 1)'
                : `${params.initialWaitMonths} ${params.initialWaitMonths === 1 ? 'mo' : 'mos'}`
            }
            min={0}
            max={6}
            step={1}
            value={params.initialWaitMonths}
            onChange={(v) => update('initialWaitMonths', v)}
          />
        )}

        {!isDipBuyAthSell &&
          (params.deploymentStrategy === 'dca' ||
            params.deploymentStrategy === 'drawdown_tranches') && (() => {
            const deltaPct = Math.round(
              (params.day1EquityPct - params.currentEquityPct) * 100,
            );
            const timingPhrase =
              params.initialWaitMonths === 0
                ? 'on Day 1'
                : `at Month ${params.initialWaitMonths}`;
            return (
              <div className="space-y-1">
                <SliderField
                  label={
                    params.initialWaitMonths === 0
                      ? 'Day 1 Equity Allocation'
                      : `Initial Equity Allocation (Month ${params.initialWaitMonths})`
                  }
                  display={`${Math.round(params.day1EquityPct * 100)}%`}
                  min={0}
                  max={1}
                  step={0.05}
                  value={params.day1EquityPct}
                  onChange={(v) => update('day1EquityPct', v)}
                />
                {deltaPct !== 0 && (
                  <p className="text-[10px] text-slate-400 leading-snug">
                    {deltaPct > 0
                      ? `Buys +${deltaPct}% into equities ${timingPhrase} from Current Allocation.`
                      : `Sells ${Math.abs(deltaPct)}% of equities into cash ${timingPhrase} from Current Allocation.`}
                  </p>
                )}
              </div>
            );
          })()}

        {!isDipBuyAthSell &&
          (params.deploymentStrategy === 'dca' ||
            params.deploymentStrategy === 'drawdown_tranches') && (
          <div className="space-y-2.5">
            <SliderField
              label={
                params.deploymentStrategy === 'dca'
                  ? 'DCA Window'
                  : 'Dip-Accel Window (Max Months)'
              }
              display={`${params.dcaMonths} mos`}
              min={6}
              max={48}
              step={6}
              value={params.dcaMonths}
              onChange={(v) => update('dcaMonths', v)}
              tooltip={
                params.deploymentStrategy === 'drawdown_tranches' ? (
                  <>
                    <div className="font-semibold text-sky-300 mb-1">
                      DCA + Dip Acceleration Schedule
                    </div>
                    <p>
                      Phases the remaining equity gap over at most{' '}
                      <strong className="text-slate-100">{params.dcaMonths} months</strong>{' '}
                      (at your chosen step frequency) if no dips occur.
                    </p>
                    <p className="mt-1.5 font-semibold text-slate-200">
                      Accelerated buys on drawdown from local peak:
                    </p>
                    <ul className="mt-1 space-y-0.5 text-slate-300">
                      <li>
                        <strong className="text-emerald-300">-10% drop:</strong> invests{' '}
                        <strong className="text-slate-100">1/3 (~33%)</strong> of remaining equity gap
                      </li>
                      <li>
                        <strong className="text-emerald-300">-20% drop:</strong> invests{' '}
                        <strong className="text-slate-100">1/2 (50%)</strong> of remaining equity gap
                      </li>
                      <li>
                        <strong className="text-emerald-300">-30% drop:</strong> invests{' '}
                        <strong className="text-slate-100">100%</strong> of remaining equity gap (reaches Target Equity)
                      </li>
                    </ul>
                    <p className="mt-1.5 text-[10px] text-slate-400">
                      Crossing multiple thresholds in one step triggers all crossed tiers together. If paired with Sell at -N% ATH, the exit rule is deferred until deployment finishes so dip buys run uninterrupted.
                    </p>
                  </>
                ) : undefined
              }
            />
            <SliderField
              label="Step Frequency"
              display={formatStepFrequency(params.dcaStepMonths)}
              min={1}
              max={12}
              step={1}
              value={params.dcaStepMonths}
              onChange={(v) => update('dcaStepMonths', v)}
            />
          </div>
        )}

        {/* Live Deployment Strategy Explanation */}
        <div className="rounded-xl bg-slate-950/75 border border-slate-800 p-3 space-y-1.5 text-[11px]">
          <div>
            <div className="font-semibold text-violet-300">
              {isDipBuyAthSell
                ? 'Entry Controlled by Market Timing'
                : activeDeploymentDoc.title}
            </div>
            <div className="text-slate-400 mt-0.5">
              {isDipBuyAthSell
                ? 'Dip Buy (-15/-30/-40%) → ATH Sell (+15/+30/+40%) overrides Capital Deployment.'
                : activeDeploymentDoc.tagline}
            </div>
          </div>
          {!isDipBuyAthSell && (
            <p className="text-slate-300 leading-relaxed">
              {activeDeploymentDoc.summary}
            </p>
          )}
        </div>
      </CollapsibleSection>

      {/* 5. Market Timing & Exit Strategy */}
      <CollapsibleSection
        title="Market Timing & Exit Strategy"
        badge={
          params.marketTimingStrategy === 'buy_and_hold'
            ? 'Buy & Hold'
            : params.marketTimingStrategy === 'drawdown_exit'
              ? `Sell -${Math.round(params.drawdownExitDropPct * 100)}%`
              : 'Dip Buy → ATH'
        }
        isOpen={openSections.marketTiming}
        onToggle={() => toggleSection('marketTiming')}
      >
        <label className="block space-y-1">
          <span className="text-xs text-slate-300">Market Timing / Exit Rule</span>
          <select
            value={params.marketTimingStrategy}
            onChange={(e) =>
              update('marketTimingStrategy', e.target.value as MarketTimingStrategy)
            }
            className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
          >
            <option value="buy_and_hold">Stay Invested (Buy &amp; Hold)</option>
            <option value="drawdown_exit">
              Sell at -{Math.round(params.drawdownExitDropPct * 100)}% ATH → Buy Back
            </option>
            <option value="dip_buy_ath_sell">
              Buy Dips (-15/-30/-40%) → Sell ATH (+15/+30/+40%)
            </option>
          </select>
        </label>

        {params.marketTimingStrategy === 'drawdown_exit' && (
          <div className="space-y-2.5 pt-1">
            <SliderField
              label="Sell Trigger (Drop from ATH)"
              display={`-${Math.round(params.drawdownExitDropPct * 100)}%`}
              min={0.05}
              max={0.5}
              step={0.05}
              value={params.drawdownExitDropPct}
              onChange={(v) => update('drawdownExitDropPct', v)}
            />
            <SliderField
              label="Buy-Back Wait Window"
              display={`${params.drawdownExitReentryMonths} ${params.drawdownExitReentryMonths === 1 ? 'mo' : 'mos'}`}
              min={1}
              max={36}
              step={1}
              value={params.drawdownExitReentryMonths}
              onChange={(v) => update('drawdownExitReentryMonths', v)}
            />
            <SliderField
              label="Buy-Back Spread"
              display={
                params.drawdownExitSpreadMonths === 1
                  ? '1 mo (Lump Sum)'
                  : `${params.drawdownExitSpreadMonths} mos`
              }
              min={1}
              max={24}
              step={1}
              value={params.drawdownExitSpreadMonths}
              onChange={(v) => update('drawdownExitSpreadMonths', v)}
            />
            {params.drawdownExitSpreadMonths > 1 && (
              <div className="space-y-1">
                <SliderField
                  label="Buy-Back Step Frequency"
                  display={formatStepFrequency(params.drawdownExitSpreadStepMonths)}
                  min={1}
                  max={12}
                  step={1}
                  value={params.drawdownExitSpreadStepMonths}
                  onChange={(v) => update('drawdownExitSpreadStepMonths', v)}
                />
                <p className="text-[10px] text-slate-400 leading-snug">
                  Deploys in {getDrawdownExitTotalTranches(params)}{' '}
                  {getDrawdownExitTotalTranches(params) === 1 ? 'tranche' : 'tranches'} over{' '}
                  {params.drawdownExitSpreadMonths} mos (every{' '}
                  {params.drawdownExitSpreadStepMonths}{' '}
                  {params.drawdownExitSpreadStepMonths === 1 ? 'mo' : 'mos'}).
                </p>
              </div>
            )}
          </div>
        )}

        {params.deploymentStrategy === 'drawdown_tranches' &&
          params.marketTimingStrategy === 'drawdown_exit' && (
            <p className="text-[11px] text-sky-300/90 bg-sky-500/10 border border-sky-500/25 rounded-lg px-2.5 py-2 leading-snug">
              Sell at -{Math.round(params.drawdownExitDropPct * 100)}% is deferred while DCA + Dip Acceleration is deploying, so dip buys execute uninterrupted; it arms once deployment completes.
            </p>
          )}

        {/* Live Market Timing Explanation */}
        <div className="rounded-xl bg-slate-950/75 border border-slate-800 p-3 space-y-1.5 text-[11px]">
          <div>
            <div className="font-semibold text-sky-300">
              {activeMarketTimingDoc.title}
            </div>
            <div className="text-slate-400 mt-0.5">
              {activeMarketTimingDoc.tagline}
            </div>
          </div>
          <p className="text-slate-300 leading-relaxed">
            {activeMarketTimingDoc.summary}
          </p>
        </div>

        <div className="space-y-1">
          <span className="text-xs text-slate-300 block">ATH Trigger Index</span>
          <div className="grid grid-cols-2 rounded-lg bg-slate-950 border border-slate-700 p-0.5 text-xs">
            {(['sp500', 'nasdaq'] as AthTriggerIndex[]).map((idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => update('athTriggerIndex', idx)}
                className={`py-1 rounded-md font-medium transition cursor-pointer ${
                  params.athTriggerIndex === idx
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {idx === 'sp500' ? 'S&P 500' : 'NASDAQ'}
              </button>
            ))}
          </div>
          <p className="text-[10px] text-slate-400 leading-snug">
            Index used for ATH Drawdown Exit and Dip Buy → ATH Sell triggers (NASDAQ from 1971-02 onward; S&amp;P 500 fallback earlier).
          </p>
        </div>

        <div className="space-y-1">
          <span className="text-xs text-slate-300 block">Peak Reference</span>
          <div className="grid grid-cols-2 rounded-lg bg-slate-950 border border-slate-700 p-0.5 text-xs">
            {(
              [
                { value: 'ath', label: 'All-Time High' },
                { value: 'local_peak', label: 'Peak Since Entry' },
              ] as Array<{ value: DrawdownReference; label: string }>
            ).map((opt) => (
              <button
                key={opt.value}
                type="button"
                onClick={() => update('drawdownReference', opt.value)}
                className={`py-1 rounded-md font-medium transition cursor-pointer ${
                  params.drawdownReference === opt.value
                    ? 'bg-emerald-600 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <p className="text-[10px] text-slate-400 leading-snug">
            Peak Since Entry measures drops from the highest close since retirement start or last re-entry (so post-bubble crashes like 2007–08 NASDAQ still trigger).
          </p>
        </div>
      </CollapsibleSection>

      {/* 5. Drawdown Strategy */}
      <CollapsibleSection
        title="Drawdown Strategy"
        isOpen={openSections.drawdown}
        onToggle={() => toggleSection('drawdown')}
      >

        <label className="block space-y-1">
          <span className="text-xs text-slate-300">Withdrawal Rule</span>
          <select
            value={params.withdrawalStrategy}
            onChange={(e) =>
              update('withdrawalStrategy', e.target.value as WithdrawalStrategy)
            }
            className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
          >
            <option value="fixed">Fixed Inflation-Adjusted Spending</option>
            <option value="cash_bucket">
              5-Yr Cash-Bucket Volatility Shield
            </option>
            <option value="guardrails">
              Dynamic Guardrails (-15% in Bear Markets)
            </option>
            <option value="cash_bucket_guardrails">
              Cash-Bucket Shield + Dynamic Guardrails
            </option>
          </select>
        </label>

        <label className="block space-y-1">
          <span className="text-xs text-slate-300">5-Yr Reserve Role</span>
          <select
            value={params.cashReserveMode}
            onChange={(e) =>
              update('cashReserveMode', e.target.value as CashReserveMode)
            }
            className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2.5 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-emerald-500"
          >
            <option value="dynamic_bucket">Dynamic Bucket</option>
            <option value="spend_first">Spend First (Yr 1–5)</option>
          </select>
        </label>


        {/* Account Withdrawal Order (Drag to Reorder) */}
        <div className="space-y-1.5 pt-1">
          <div className="flex items-center justify-between">
            <span className="text-xs text-slate-300">
              Account Withdrawal Order
            </span>
            <span className="text-[10px] text-slate-500">Drag to reorder</span>
          </div>
          <div className="space-y-1.5">
            {params.withdrawalOrder.map((acct, index) => {
              const meta = ACCOUNT_META[acct];
              const moveItem = (fromIdx: number, toIdx: number) => {
                if (toIdx < 0 || toIdx >= params.withdrawalOrder.length || fromIdx === toIdx) {
                  return;
                }
                const next = [...params.withdrawalOrder];
                const [moved] = next.splice(fromIdx, 1);
                next.splice(toIdx, 0, moved);
                update('withdrawalOrder', next);
              };

              return (
                <div
                  key={acct}
                  draggable
                  onDragStart={() => setDraggedAccount(acct)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={() => {
                    if (!draggedAccount || draggedAccount === acct) return;
                    const fromIdx = params.withdrawalOrder.indexOf(draggedAccount);
                    const toIdx = params.withdrawalOrder.indexOf(acct);
                    moveItem(fromIdx, toIdx);
                    setDraggedAccount(null);
                  }}
                  onDragEnd={() => setDraggedAccount(null)}
                  className={`flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition cursor-grab active:cursor-grabbing ${
                    draggedAccount === acct
                      ? 'bg-emerald-500/15 border-emerald-500/60 opacity-75'
                      : 'bg-slate-950/80 border-slate-800 hover:border-slate-700'
                  }`}
                  title={meta.taxNote}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <GripVertical className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                    <span className="w-4 h-4 rounded-full bg-slate-800 text-slate-300 text-[10px] font-bold inline-flex items-center justify-center shrink-0">
                      {index + 1}
                    </span>
                    <span className="font-medium text-slate-200 truncate">
                      {meta.label}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                        acct === 'tfsa'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : acct === 'rrsp'
                            ? 'bg-amber-500/15 text-amber-300'
                            : 'bg-sky-500/15 text-sky-300'
                      }`}
                    >
                      {meta.badge}
                    </span>
                    <button
                      type="button"
                      disabled={index === 0}
                      onClick={() => moveItem(index, index - 1)}
                      className="p-0.5 rounded text-slate-400 hover:text-slate-200 disabled:opacity-25 cursor-pointer disabled:cursor-default"
                      aria-label={`Move ${meta.label} up`}
                    >
                      <ArrowUp className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      disabled={index === params.withdrawalOrder.length - 1}
                      onClick={() => moveItem(index, index + 1)}
                      className="p-0.5 rounded text-slate-400 hover:text-slate-200 disabled:opacity-25 cursor-pointer disabled:cursor-default"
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

        {/* Live Withdrawal Strategy Explanation */}
        <div className="rounded-xl bg-slate-950/75 border border-slate-800 p-3 space-y-2 text-[11px]">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="font-semibold text-emerald-300">
                {activeWithdrawalDoc.title}
              </div>
              <div className="text-slate-400 mt-0.5">
                {activeWithdrawalDoc.tagline}
              </div>
            </div>
          </div>
          <ul className="space-y-1 text-slate-300 list-disc pl-3.5">
            {activeWithdrawalDoc.howItWorks.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          <div className="pt-1.5 border-t border-slate-800/80 text-slate-400">
            <span className="font-semibold text-sky-300">
              Reserve ({activeReserveDoc.title}):
            </span>{' '}
            {activeReserveDoc.tagline}
          </div>
        </div>
      </CollapsibleSection>
      <CollapsibleSection
        title="Scheduled Expenses & Income"
        isOpen={openSections.scheduledExpenses}
        onToggle={() => toggleSection('scheduledExpenses')}
      >
        <p className="text-[11px] text-slate-500">
          Schedule one-time or periodic expenses and income in today&apos;s dollars. Amounts are automatically adjusted for inflation; taxable income deducts Canadian marginal tax.
        </p>
        <form onSubmit={addScheduledExpense} className="space-y-2.5">
          <div className="space-y-1">
            <span className="block text-[11px] text-slate-400">Type</span>
            <div className="grid grid-cols-3 gap-1 rounded-lg bg-slate-950 p-1 border border-slate-800 text-[10px]">
              {(
                [
                  { value: 'expense', label: 'Expense' },
                  { value: 'taxable_income', label: 'Taxable Inc.' },
                  { value: 'non_taxable_income', label: 'Non-Tax Inc.' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setEventKind(opt.value)}
                  className={`rounded-md py-1.5 px-1 font-medium transition cursor-pointer ${
                    eventKind === opt.value
                      ? opt.value === 'expense'
                        ? 'bg-amber-500/20 text-amber-200 border border-amber-500/40'
                        : 'bg-emerald-500/20 text-emerald-200 border border-emerald-500/40'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-1">
            <span className="block text-[11px] text-slate-400">Frequency</span>
            <div className="grid grid-cols-2 gap-1 rounded-lg bg-slate-950 p-1 border border-slate-800 text-[11px]">
              {(
                [
                  { value: 'one_time', label: 'One Time' },
                  { value: 'periodic', label: 'Periodic' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setEventFrequency(opt.value)}
                  className={`rounded-md py-1.5 px-2 font-medium transition cursor-pointer ${
                    eventFrequency === opt.value
                      ? 'bg-slate-800 text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {eventFrequency === 'one_time' ? (
            <label className="block text-[11px] text-slate-400 space-y-1">
              <span>Year since retirement start</span>
              <input
                type="number"
                required
                min="0"
                max={params.horizonYears}
                step="any"
                value={expenseYears}
                onChange={(event) => setExpenseYears(event.target.value)}
                placeholder="1.5"
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-slate-200"
              />
            </label>
          ) : (
            <div className="space-y-2">
              <label className="block text-[11px] text-slate-400 space-y-1">
                <span>Every (months)</span>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-slate-400">Every</span>
                  <input
                    type="number"
                    required
                    min="1"
                    step="1"
                    value={intervalMonths}
                    onChange={(event) => setIntervalMonths(event.target.value)}
                    className="w-20 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
                  />
                  <span className="text-xs text-slate-400">month(s)</span>
                </div>
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="block text-[11px] text-slate-400 space-y-1">
                  <span>Starting Year</span>
                  <input
                    type="number"
                    required
                    min="1"
                    max={params.horizonYears}
                    step="1"
                    value={startYear}
                    onChange={(event) => setStartYear(event.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
                  />
                </label>
                <label className="block text-[11px] text-slate-400 space-y-1">
                  <span>End Year</span>
                  <input
                    type="number"
                    required
                    min={Math.max(1, Number(startYear) || 1)}
                    max={params.horizonYears}
                    step="1"
                    value={endYear}
                    onChange={(event) => setEndYear(event.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-200"
                  />
                </label>
              </div>
            </div>
          )}

          <label className="block text-[11px] text-slate-400 space-y-1">
            <span>Description</span>
            <input
              type="text"
              required
              maxLength={80}
              value={expenseDescription}
              onChange={(event) => setExpenseDescription(event.target.value)}
              placeholder={
                eventKind === 'expense'
                  ? 'Gift, renovation, travel'
                  : 'Pension, inheritance, rental income'
              }
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-slate-200 placeholder:text-slate-600"
            />
          </label>
          <label className="block text-[11px] text-slate-400 space-y-1">
            <span>Amount in today&apos;s dollars (CAD)</span>
            <input
              type="number"
              required
              min="0.01"
              step="0.01"
              value={expenseAmount}
              onChange={(event) => setExpenseAmount(event.target.value)}
              placeholder="0.00"
              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 text-xs text-slate-200 placeholder:text-slate-600"
            />
          </label>
          <button
            type="submit"
            className="w-full rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25 cursor-pointer"
          >
            {eventKind === 'expense' ? 'Add Scheduled Expense' : 'Add Scheduled Income'}
          </button>
        </form>
        {scheduledExpenses.length > 0 && (
          <ul className="space-y-1.5">
            {scheduledExpenses.map((command) => {
              const kindLabel =
                command.kind === 'taxable_income'
                  ? 'Taxable Inc.'
                  : command.kind === 'non_taxable_income'
                    ? 'Non-Tax Inc.'
                    : 'Expense';
              const scheduleLabel =
                command.frequency === 'periodic'
                  ? `Every ${command.intervalMonths}mo · Yr ${command.startYear}–${command.endYear}`
                  : command.yearsAfterStart !== undefined
                    ? `Yr ${command.yearsAfterStart}`
                    : (command.date ?? '');
              const amountLabel =
                command.amountReal !== undefined
                  ? `${formatCad(command.amountReal)} today's $`
                  : formatCad(command.amountNominal ?? 0);

              return (
                <li
                  key={command.id}
                  className="flex items-center justify-between gap-2 rounded-lg border border-slate-700 bg-slate-900/70 px-2.5 py-1.5 text-[11px] text-slate-300"
                >
                  <span className="min-w-0">
                    <span
                      className={`mr-1.5 inline-block rounded px-1 py-0.5 text-[9px] font-semibold uppercase ${
                        command.kind === 'taxable_income' || command.kind === 'non_taxable_income'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : 'bg-amber-500/15 text-amber-300'
                      }`}
                    >
                      {kindLabel}
                    </span>
                    {scheduleLabel} · {command.description} · {amountLabel}
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove ${command.description}`}
                    onClick={() =>
                      onChangeScheduledExpenses(
                        scheduledExpenses.filter((item) => item.id !== command.id),
                      )
                    }
                    className="shrink-0 text-slate-500 hover:text-rose-300 cursor-pointer"
                  >
                    ×
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </CollapsibleSection>
    </aside>
  );
}

interface CollapsibleSectionProps {
  title: string;
  badge?: string;
  isOpen: boolean;
  onToggle: () => void;
  withBorder?: boolean;
  headerAction?: ReactNode;
  children: ReactNode;
}

function CollapsibleSection({
  title,
  badge,
  isOpen,
  onToggle,
  withBorder = true,
  headerAction,
  children,
}: CollapsibleSectionProps) {
  return (
    <section
      className={`space-y-3 ${withBorder ? 'border-t border-slate-800 pt-4' : ''}`}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={isOpen}
          className="flex-1 flex items-center justify-between gap-2 text-left group cursor-pointer"
        >
          <span className="inline-flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-400 group-hover:text-slate-200 transition">
            {isOpen ? (
              <ChevronDown className="w-3.5 h-3.5 text-slate-500 group-hover:text-slate-300" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5 text-slate-500 group-hover:text-slate-300" />
            )}
            {title}
          </span>
          {!isOpen && badge && (
            <span className="text-[11px] font-medium text-emerald-400/90 tabular-nums">
              {badge}
            </span>
          )}
        </button>
        {headerAction}
      </div>
      {isOpen && <div className="space-y-3">{children}</div>}
    </section>
  );
}

interface NumberFieldProps {
  label: string;
  value: number;
  step?: number;
  max?: number;
  disabled?: boolean;
  onChange: (value: number) => void;
}

function NumberField({
  label,
  value,
  step = 1,
  max,
  disabled = false,
  onChange,
}: NumberFieldProps) {
  const [draft, setDraft] = useState(String(value));
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const isFocused =
      typeof document !== 'undefined' && document.activeElement === inputRef.current;
    if (!isFocused || Number(draft) !== value) {
      if (!isFocused) {
        setDraft(String(value));
      }
    }
  }, [value, draft]);

  return (
    <label className="block space-y-1">
      <span className="text-[11px] text-slate-400 block truncate">{label}</span>
      <input
        ref={inputRef}
        type="number"
        value={draft}
        step={step}
        max={max}
        disabled={disabled}
        onChange={(e) => {
          const raw = e.target.value;
          setDraft(raw);
          if (raw.trim() === '') return;
          const parsed = Number(raw);
          if (Number.isFinite(parsed)) {
            onChange(max !== undefined ? Math.min(max, parsed) : parsed);
          }
        }}
        onBlur={() => {
          if (draft.trim() === '' || !Number.isFinite(Number(draft))) {
            setDraft(String(value));
          }
        }}
        className="w-full rounded-lg bg-slate-950 border border-slate-700 px-2 py-1 text-xs text-slate-100 focus:outline-none focus:border-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed"
      />
    </label>
  );
}

interface SliderFieldProps {
  label: string;
  display: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
  tooltip?: ReactNode;
}

function SliderField({
  label,
  display,
  value,
  min,
  max,
  step,
  onChange,
  tooltip,
}: SliderFieldProps) {
  return (
    <div className="space-y-1">
      <div className="flex justify-between items-center text-xs gap-2">
        <div className="flex items-center gap-1 min-w-0">
          <span className="text-slate-300">{label}</span>
          {tooltip && (
            <div className="relative group/slider-tip inline-flex items-center shrink-0">
              <button
                type="button"
                className="text-slate-400 hover:text-emerald-300 focus:text-emerald-300 focus:outline-none cursor-help"
                aria-label={`About ${label}`}
              >
                <Info className="w-3.5 h-3.5" />
              </button>
              <div
                role="tooltip"
                className="pointer-events-none opacity-0 group-hover/slider-tip:opacity-100 group-focus-within/slider-tip:opacity-100 transition-opacity duration-150 fixed sm:absolute left-0 top-full mt-1.5 z-50 w-72 rounded-xl bg-slate-900 border border-slate-700 p-3 shadow-2xl text-[11px] text-slate-200 leading-relaxed"
              >
                {tooltip}
              </div>
            </div>
          )}
        </div>
        <span className="font-semibold text-emerald-400 shrink-0">{display}</span>
      </div>
      <RangeSlider
        value={value}
        min={min}
        max={max}
        step={step}
        onChange={onChange}
        ariaLabel={label}
      />
    </div>
  );
}
