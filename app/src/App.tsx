import { useEffect, useMemo, useRef, useState } from 'react';
import { BarChart3, BookOpen, History, Info, Loader2, ShieldCheck, Trophy, X } from 'lucide-react';
import { GauntletView } from './components/GauntletView';
import { ReplayView } from './components/ReplayView';
import { Sidebar } from './components/Sidebar';
import { StrategyGuideModal } from './components/StrategyGuideModal';
import { StrategyOptimizerModal } from './components/StrategyOptimizerModal';
import {
  DEFAULT_PARAMS,
} from './engine/simulator';
import {
  buildDailySeries,
  buildMonthlySeries,
  buildNasdaqLookup,
} from './engine/sp500';
import type {
  DailyPoint,
  MonthlyPoint,
  RawSp500File,
  SimulationParams,
  ScheduledExpenseCommand,
} from './engine/types';
import {
  clearSavedGridSearch,
  clearSavedParams,
  loadSavedConfiguration,
  saveConfiguration,
} from './utils/storage';
import { useDebouncedValue } from './utils/useDebouncedValue';
import { useIncrementalGauntlet } from './utils/useIncrementalGauntlet';

type ActiveTab = 'gauntlet' | 'replay';

export function App() {
  const [series, setSeries] = useState<MonthlyPoint[] | null>(null);
  const [dailySeries, setDailySeries] = useState<DailyPoint[] | null>(null);
  const [nasdaqSeries, setNasdaqSeries] = useState<MonthlyPoint[] | null>(null);
  const [nasdaqDailySeries, setNasdaqDailySeries] = useState<DailyPoint[] | null>(null);
  const [meta, setMeta] = useState<{ startDate: string; endDate: string; count: number } | null>(null);
  const [nasdaqMeta, setNasdaqMeta] = useState<{ startDate: string; endDate: string; count: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [savedConfiguration] = useState(() => loadSavedConfiguration(DEFAULT_PARAMS));
  const [params, setParams] = useState<SimulationParams>(savedConfiguration.params);
  const [scheduledExpenses, setScheduledExpenses] = useState<ScheduledExpenseCommand[]>(savedConfiguration.scheduledExpenses);
  const debouncedParams = useDebouncedValue(params, 500);
  const isUpdating = debouncedParams !== params;
  const [realMode, setRealMode] = useState(true);
  const [activeTab, setActiveTab] = useState<ActiveTab>('gauntlet');
  const [selectedStartYm, setSelectedStartYm] = useState('1966-01');
  const [showStrategyGuide, setShowStrategyGuide] = useState(false);
  const [showOptimizer, setShowOptimizer] = useState(false);
  const [showPrivacy, setShowPrivacy] = useState(false);
  const prevTightThresholdRef = useRef(params.tightThresholdPct);
  const prevIncludePartialRef = useRef(params.includePartialHorizon);

  useEffect(() => {
    saveConfiguration(params, scheduledExpenses, DEFAULT_PARAMS);
  }, [params, scheduledExpenses]);

  useEffect(() => {
    if (params.tightThresholdPct !== prevTightThresholdRef.current) {
      prevTightThresholdRef.current = params.tightThresholdPct;
      clearSavedGridSearch();
    }
  }, [params.tightThresholdPct]);

  useEffect(() => {
    if (params.includePartialHorizon !== prevIncludePartialRef.current) {
      prevIncludePartialRef.current = params.includePartialHorizon;
      clearSavedGridSearch();
    }
  }, [params.includePartialHorizon]);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch('data/sp500.json').then((res) => {
        if (!res.ok) throw new Error(`Failed to load data/sp500.json (HTTP ${res.status})`);
        return res.json() as Promise<RawSp500File>;
      }),
      fetch('data/nasdaq.json').then((res) => {
        if (!res.ok) throw new Error(`Failed to load data/nasdaq.json (HTTP ${res.status})`);
        return res.json() as Promise<RawSp500File>;
      }),
    ])
      .then(([spRaw, nasdaqRaw]) => {
        if (cancelled) return;
        setSeries(buildMonthlySeries(spRaw));
        setDailySeries(buildDailySeries(spRaw));
        setNasdaqSeries(buildMonthlySeries(nasdaqRaw));
        setNasdaqDailySeries(buildDailySeries(nasdaqRaw));
        setMeta({
          startDate: spRaw.startDate,
          endDate: spRaw.endDate,
          count: spRaw.count,
        });
        setNasdaqMeta({
          startDate: nasdaqRaw.startDate,
          endDate: nasdaqRaw.endDate,
          count: nasdaqRaw.count,
        });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const nasdaqLookup = useMemo(
    () => buildNasdaqLookup(nasdaqSeries, nasdaqDailySeries),
    [nasdaqSeries, nasdaqDailySeries],
  );

  const gauntlet = useIncrementalGauntlet({
    series,
    params: debouncedParams,
    isDebouncing: isUpdating,
    enabled: activeTab === 'gauntlet',
    dailySeries: dailySeries ?? undefined,
    nasdaqSeries,
    nasdaqDailySeries: nasdaqDailySeries ?? undefined,
    nasdaqLookup,
    scheduledExpenses,
  });
  const gauntletSummary = gauntlet.summary;

  if (error) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6">
        <div className="max-w-md bg-rose-950/40 border border-rose-500/40 rounded-2xl p-6 text-sm text-rose-200 space-y-2">
          <h1 className="text-lg font-bold">Could not load market datasets</h1>
          <p>{error}</p>
        </div>
      </div>
    );
  }

  if (!series || !nasdaqSeries) {
    return (
      <div className="min-h-screen flex items-center justify-center gap-3 text-slate-300">
        <Loader2 className="w-5 h-5 animate-spin text-emerald-400" />
        <span className="text-sm">Loading S&amp;P 500 &amp; NASDAQ historical datasets...</span>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      {/* Top Bar */}
      <header className="sticky top-0 z-20 backdrop-blur-md bg-slate-950/85 border-b border-slate-800/80">
        <div className="max-w-[1600px] mx-auto px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="text-lg sm:text-xl font-bold tracking-tight text-slate-50">
              The Lagom Retirement Planner
            </h1>
            <p>
             A Right-Sized Retirement Simulator for Canadians
            </p>
            <p className="text-xs text-slate-400">
              Backtested on Yahoo Finance ^GSPC ({meta?.startDate} → {meta?.endDate},{' '}
              {meta?.count.toLocaleString()} days) &amp; ^IXIC ({nasdaqMeta?.startDate} →{' '}
              {nasdaqMeta?.endDate}, {nasdaqMeta?.count.toLocaleString()} days)
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            {/* Real vs Nominal Dollar Toggle */}
            <div className="inline-flex items-center gap-1.5">
              <div className="inline-flex rounded-xl bg-slate-900 border border-slate-800 p-1 text-xs">
                <button
                  type="button"
                  onClick={() => setRealMode(true)}
                  className={`px-3 py-1.5 rounded-lg font-medium transition cursor-pointer ${
                    realMode
                      ? 'bg-emerald-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Today&apos;s Dollars (Real)
                </button>
                <button
                  type="button"
                  onClick={() => setRealMode(false)}
                  className={`px-3 py-1.5 rounded-lg font-medium transition cursor-pointer ${
                    !realMode
                      ? 'bg-sky-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Nominal Dollars
                </button>
              </div>
              <div className="relative group/realmode inline-flex items-center">
                <button
                  type="button"
                  aria-label="Explain Today's Dollars vs Nominal Dollars"
                  className="p-1.5 rounded-lg text-slate-400 hover:text-emerald-300 focus:text-emerald-300 focus:outline-none cursor-help"
                >
                  <Info className="w-4 h-4" />
                </button>
                <div
                  role="tooltip"
                  className="pointer-events-none opacity-0 group-hover/realmode:opacity-100 group-focus-within/realmode:opacity-100 transition-opacity duration-150 fixed sm:absolute right-0 top-full mt-1.5 z-50 w-80 rounded-xl bg-slate-900 border border-slate-700 p-3 shadow-2xl text-[11px] text-slate-200 space-y-2 leading-relaxed"
                >
                  <div>
                    <span className="font-semibold text-emerald-300">
                      Today&apos;s Dollars (Real):
                    </span>{' '}
                    Divides future balances, spending, and transactions by cumulative inflation
                    (<code className="text-slate-300">(1 + inflation)^years</code>) so you can see
                    true purchasing power in Day-1 dollars.
                  </div>
                  <div>
                    <span className="font-semibold text-sky-300">
                      Nominal Dollars:
                    </span>{' '}
                    Shows actual future statement balances (including market growth, cash
                    interest, and inflation-indexed expenses) without deflating for purchasing power.
                  </div>
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setShowStrategyGuide(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs font-medium text-emerald-300 transition cursor-pointer"
            >
              <BookOpen className="w-3.5 h-3.5" />
              Strategy Guide
            </button>

            <button
              type="button"
              onClick={() => setShowOptimizer(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/40 text-xs font-semibold text-amber-300 transition cursor-pointer"
            >
              <Trophy className="w-3.5 h-3.5" />
              Find Best Strategy
            </button>

            {/* Mode Switcher */}
            <nav className="inline-flex rounded-xl bg-slate-900 border border-slate-800 p-1 text-xs">
              <TabButton
                active={activeTab === 'gauntlet'}
                onClick={() => setActiveTab('gauntlet')}
                icon={<BarChart3 className="w-3.5 h-3.5" />}
                label="Historical Gauntlet"
              />
              <TabButton
                active={activeTab === 'replay'}
                onClick={() => setActiveTab('replay')}
                icon={<History className="w-3.5 h-3.5" />}
                label="Era Replay"
              />
            </nav>

            <button
              type="button"
              onClick={() => setShowPrivacy(true)}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-300 hover:text-sky-200 underline underline-offset-2 cursor-pointer"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              Privacy & Terms
            </button>

          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-[1600px] mx-auto px-4 sm:px-6 py-6 flex flex-col lg:flex-row gap-6">
        <Sidebar
          params={params}
          scheduledExpenses={scheduledExpenses}
          onChangeScheduledExpenses={setScheduledExpenses}
          selectedStartYm={selectedStartYm}
          onSelectStartYm={setSelectedStartYm}
          onChange={setParams}
          onReset={() => {
            clearSavedParams();
            setParams(DEFAULT_PARAMS);
            setScheduledExpenses([]);
          }}
        />

        <div className="flex-1 min-w-0 relative">
          {isUpdating && activeTab === 'replay' && (
            <div className="pointer-events-none fixed top-20 left-1/2 -translate-x-1/2 z-40 inline-flex items-center gap-2.5 rounded-full bg-slate-900/95 border border-emerald-400/60 px-5 py-2.5 text-sm font-semibold text-emerald-300 shadow-2xl shadow-emerald-950/60 backdrop-blur-md">
              <Loader2 className="w-4 h-4 animate-spin text-emerald-400" />
              Updating simulation...
            </div>
          )}
          <div className={isUpdating && activeTab === 'replay' ? 'opacity-80 transition-opacity' : 'transition-opacity'}>
            {activeTab === 'gauntlet' && gauntletSummary && (
              <GauntletView
                summary={gauntletSummary}
                cohortSlots={gauntlet.cohortSlots}
                pendingStartYms={gauntlet.pendingStartYms}
                realMode={realMode}
                horizonYears={debouncedParams.horizonYears}
                includePartialHorizon={debouncedParams.includePartialHorizon}
                tightThresholdPct={debouncedParams.tightThresholdPct}
                endingWealthAfterTax={debouncedParams.endingWealthAfterTax}
                province={debouncedParams.province}
                selectedStartYm={selectedStartYm}
                onSelectCohort={(ym) => {
                  setSelectedStartYm(ym);
                  setActiveTab('replay');
                }}
              />
            )}
            {activeTab === 'replay' && (
              <ReplayView
                series={series}
                dailySeries={dailySeries ?? undefined}
                nasdaqSeries={nasdaqSeries}
                nasdaqDailySeries={nasdaqDailySeries ?? undefined}
                nasdaqLookup={nasdaqLookup}
                params={debouncedParams}
                scheduledExpenses={scheduledExpenses}
                realMode={realMode}
                selectedStartYm={selectedStartYm}
                onSelectStartYm={setSelectedStartYm}
              />
            )}
          </div>
        </div>
      </main>

      <footer className="border-t border-slate-800/80 py-4 text-center text-xs text-slate-400">
        © {new Date().getFullYear()}{' '}
        <a
          href="https://www.ambrosesoft.com"
          target="_blank"
          rel="noopener noreferrer"
          className="text-sky-300 hover:text-sky-200 underline underline-offset-2"
        >
          Ambrose Software
        </a>
      </footer>

      {showPrivacy && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          onClick={() => setShowPrivacy(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Privacy & Terms of Use"
            className="relative max-w-md w-full rounded-2xl bg-slate-900 border border-slate-700 p-6 space-y-3 text-sm text-slate-200 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              aria-label="Close"
              onClick={() => setShowPrivacy(false)}
              className="absolute top-3 right-3 text-slate-400 hover:text-slate-200 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
            <h2 className="text-base font-semibold text-slate-50">Privacy &amp; Terms of Use</h2>
            <h3 className="text-sm font-semibold text-slate-100">Data Privacy</h3>
            <p>
              Nothing is transferred over the internet. All calculations are done locally in your
              browser, but your settings and results are stored in the browser&apos;s local storage.
            </p>
            <p>
              If you are using this tool on a public computer and privacy is important to you, make
              sure to hit the <strong>Reset</strong> button to clear the local storage.
            </p>
            <h3 className="text-sm font-semibold text-slate-100 pt-1">Terms &amp; Conditions</h3>
            <p>
              This tool is provided for educational and illustrative purposes only and is not
              financial, investment, tax, or legal advice. Results are based on historical data and
              simplified assumptions; past performance does not guarantee future results. Use it at
              your own risk. The authors and Ambrose Software accept no liability for any loss or
              decision arising from its use. Consult a qualified professional before making
              financial decisions.
            </p>
          </div>
        </div>
      )}

      <StrategyGuideModal
        open={showStrategyGuide}
        onClose={() => setShowStrategyGuide(false)}
        params={params}
        onChangeParams={setParams}
      />

      <StrategyOptimizerModal
        open={showOptimizer}
        onClose={() => setShowOptimizer(false)}
        series={series}
        dailySeries={dailySeries ?? undefined}
        nasdaqSeries={nasdaqSeries}
        nasdaqDailySeries={nasdaqDailySeries ?? undefined}
        nasdaqLookup={nasdaqLookup}
        params={debouncedParams}
        realMode={realMode}
        selectedStartYm={selectedStartYm}
        onApplyStrategy={(patch) => {
          setParams((prev) => ({ ...prev, ...patch }));
          setShowOptimizer(false);
        }}
        onApplyAndReplay={(patch, startYm) => {
          setParams((prev) => ({ ...prev, ...patch }));
          setSelectedStartYm(startYm);
          setActiveTab('replay');
          setShowOptimizer(false);
        }}
      />
    </div>
  );
}

interface TabButtonProps {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}

function TabButton({ active, onClick, icon, label }: TabButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg font-medium transition cursor-pointer ${
        active
          ? 'bg-slate-800 text-white shadow-sm'
          : 'text-slate-400 hover:text-slate-200'
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

export default App;
