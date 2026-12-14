# The Lagom Retirement Planner — A Right-Sized Retirement Simulator for Canadians

An interactive retirement backtesting & simulation app powered by Yahoo Finance historical daily data for **S&P 500** ([`data/sp500.json`](data/sp500.json), `^GSPC`, 1927–2026) and **NASDAQ Composite** ([`data/nasdaq.json`](data/nasdaq.json), `^IXIC`, 1971–2026), managed via `mise`.

---

## Quick Start & Commands

```bash
mise trust          # First time only
mise run install    # Installs npm dependencies
mise run dev        # Starts the local Vite dev server at http://localhost:5173
```

### Verification & Build

```bash
mise run typecheck  # Strict TypeScript check (tsc --noEmit)
mise run test       # Run Vitest unit tests (config + simulation + tax engine)
mise run build      # Build production bundle into docs/ (for GitHub Pages)
mise run check      # Runs typecheck + test + build
```

### GitHub Pages Deployment (`docs/`)

[`vite.config.ts`](vite.config.ts) is configured with `base: './'` and `build.outDir: 'docs'`. Running `mise run build`:
- Emits relative `./assets/...` references in `docs/index.html` so the app works at both root domains and `/<repo>/` subpaths.
- Bundles `docs/data/sp500.json`, `docs/data/nasdaq.json`, and `docs/.nojekyll`.
- [`app/src/App.tsx`](app/src/App.tsx) fetches `data/sp500.json` and `data/nasdaq.json` using relative paths.
- Commit `docs/` and configure GitHub Pages to serve from the `docs/` folder on your branch.

---

## Architecture & File Map

```text
├── simulation.config.json          # Baseline parameters + Federal/Provincial tax brackets
├── mise.toml                       # Node 22 toolchain & task definitions
├── vite.config.ts                  # Vite root (app/), base './', outDir (docs/), data middleware
├── data/
│   ├── sp500.json                  # Daily ^GSPC closes (1927-12-30 → 2026-11-25)
│   └── nasdaq.json                 # Daily ^IXIC closes (1971-02-05 → 2026-12-04)
├── docs/                           # Production build output for GitHub Pages
└── app/src/
    ├── App.tsx                     # Root state, dataset loading, 500ms debounce, top-center spinner
    ├── components/
    │   ├── Sidebar.tsx             # All simulation controls, info boxes, drag-drop withdrawal order
    │   ├── GauntletView.tsx        # Historical Gauntlet KPIs, heatmap, strategy table, scatter plot
    │   ├── ReplayView.tsx          # Era Deep-Dive Replay charts + Buy & Sell Transactions log
    │   ├── StrategyGuideModal.tsx  # Interactive guide ordered to match Sidebar sections
    │   ├── StrategyOptimizerModal.tsx # Per-start-year strategy ranker ("Find Best Strategy")
    │   └── RangeSlider.tsx         # Shared slider control
    ├── engine/
    │   ├── types.ts                # Core TypeScript interfaces (SimulationParams, CohortResult, etc.)
    │   ├── config.ts               # Validates simulation.config.json into INITIAL_SIMULATION_PARAMS
    │   ├── canadianTax.ts          # Progressive Federal/Provincial tax engine & gross-up solver
    │   ├── sp500.ts                # Monthly/daily resamplers, crisis presets, era descriptions
    │   ├── simulator.ts            # Monthly & daily simulation loops, gauntlet, transaction log
    │   ├── strategyDocs.ts         # Documentation copy for deployment, timing, withdrawal, reserve
    │   ├── config.test.ts          # Config schema & tax bracket loader tests
    │   └── simulator.test.ts       # Engine, tax, withdrawal order, NASDAQ, & transaction tests
    └── utils/
        ├── format.ts               # CAD currency and percentage formatters
        ├── storage.ts              # localStorage persistence (saveParams, loadSavedParams, clearSavedParams)
        └── useDebouncedValue.ts    # 500ms parameter debounce hook
```

---

## Features & Modeling Details

### 1. Historical Gauntlet & Era Deep-Dive Replay
- **Historical Gauntlet** ([`GauntletView.tsx`](app/src/components/GauntletView.tsx)): Stress-tests your portfolio across all complete rolling cohorts (`1928–1986` for 40-year S&P 500; `1972–1986` for 40-year NASDAQ) plus post-1986 partial-horizon stress tests. Displays corresponding **NASDAQ (`^IXIC`)** numbers alongside S&P 500 in KPI cards, heatmap tiles, strategy face-off rows, and scatter plot tooltips.
- **Era Deep-Dive Replay** ([`ReplayView.tsx`](app/src/components/ReplayView.tsx)): Inspects any crisis preset (`1929`, `1966`, `1973`, `2000`, `2007`, `2020`, `2022`) or January start year (`1928–2025`), showing:
  - Outcome summary pills (with NASDAQ comparison for `1971-02` and later).
  - Synchronized **Portfolio Balance by Sleeve** stacked area chart and **S&P 500 & NASDAQ Drawdown + Annualized Spending** chart.
  - **Buy & Sell Transactions** table at the bottom of the Portfolio Balance card (enabled via `recordTransactions: true` in `simulateCohort`), showing color-coded `Buy` / `Sell` badges, dates, event/rule, real or nominal amounts, and S&P 500 / NASDAQ closes.
- **Today's Dollars (Real) Default**: Charts default to inflation-adjusted CAD with a header toggle for Nominal CAD.

### 2. Canadian Progressive Tax Engine (`canadianTax.ts`)
- **Config-Driven Brackets**: Federal and all 10 provincial bracket tables (`ON`, `BC`, `AB`, `QC`, `MB`, `SK`, `NS`, `NB`, `NL`, `PE`), Basic Personal Amounts (BPA), and Quebec's `16.5%` federal tax abatement are stored in [`simulation.config.json`](simulation.config.json) under `taxBrackets` (with `upTo: null` mapped to `Infinity`).
- **Inflation-Indexed Brackets**: Brackets are evaluated in today's dollars (`nominal / cpiFactor`) and scaled back by `cpiFactor`.
- **Single vs. Couple (50/50 Split)**: `filingStatus: 'couple'` splits taxable income 50/50 between spouses before applying brackets, then doubles the resulting tax.
- **Exact YTD Stacking**: `ytdTaxableIncomeReal` resets every 12 months (`monthOffset % 12 === 1`). **CPP/OAS** (100% taxable) fills the bottom of the brackets first, and each monthly withdrawal solves for the exact gross withdrawal (`solveGrossWithdrawal`) needed to deliver the target net spending after incremental tax.
- **Account Tax Treatment & Drag-and-Drop Withdrawal Order**:
  - **TFSA**: `0%` tax, `0%` taxable inclusion.
  - **RRSP / RRIF**: `100%` taxable ordinary income.
  - **Non-Registered**: Tracks nominal Adjusted Cost Base (`nonRegAcb`). Only the unrealized gain ratio (`1 - nonRegAcb / nonRegBalance`) is taxed at `50%` capital gains inclusion on withdrawal.
  - **Non-Reg Unrealized Gain (%)** (`nonRegUnrealizedGainPct`, default `0%`): Located in **Accounts & Currency**. Automatically locked to `0%` (`100%` cost basis) when using cash-starting strategies (`100% Cash`, `DCA`, `DCA + Dip Acceleration`, or `Dip Buy → ATH Sell`).
  - **Withdrawal Order**: Reorderable via drag-and-drop (or Up/Down buttons) in **Drawdown Strategy** (`withdrawalOrder`).

### 3. Simulation Controls, Granularity & Persistence
- **Simulation Granularity**: Defaults to **By Day** (`"daily"`), placed in a collapsed-by-default section at the top of [`Sidebar.tsx`](app/src/components/Sidebar.tsx). Daily mode evaluates market-timing triggers, drawdowns, and 5%-drift threshold rebalancing on every trading day; **By Month** evaluates at month-end closes.
- **Strategies**:
  - **Capital Deployment**: Lump Sum, 100% Cash (Day 1), Time-Based DCA, and DCA + Dip Acceleration (`-10/-20/-30%`).
  - **Market Timing**: Buy & Hold, Sell at `-N%` ATH → Timed Re-Entry, and Dip Buy (`-15/-30/-40%`) → ATH Sell (`+15/+30/+40%`).
  - **Withdrawal & Reserve**: Fixed, 5-Yr Cash-Bucket Volatility Shield, Dynamic Guardrails, and Cash-Bucket + Guardrails, paired with `Dynamic Bucket` or `Spend First (Yr 1–5)` reserve modes.
- **Price-Only Index Caveat**: Both `^GSPC` and `^IXIC` datasets are price-only; use **Equity Dividend Yield Add-Back** (plus **Bond %**, **Cash %**, and **MER %**) to model total returns.
- **Local Storage Persistence**: All sidebar parameter changes persist in `localStorage` (`lagom-retire.simulationParams.v1`). Clicking **Reset** clears `localStorage` and restores [`simulation.config.json`](simulation.config.json) defaults.

---

## Maintainer Notes

- **Updating Tax Brackets**: Edit `taxBrackets.federal` and `taxBrackets.provinces` in [`simulation.config.json`](simulation.config.json). Use `"upTo": null` for the top unbounded bracket. The Province tooltip in [`Sidebar.tsx`](app/src/components/Sidebar.tsx) reads directly from this config.
- **Updating Market Data**: `data/sp500.json` and `data/nasdaq.json` use `{ symbol, name, source, downloadedAt, startDate, endDate, count, data: [{ d: "YYYY-MM-DD", c: number }] }`. Note that `^IXIC` starts `1971-02-05`; always guard against pre-1971 start dates before calling `findIndexByYm` on `nasdaqSeries`.
- **Engine Invariants**:
  - Keep `accountBalances.non_reg + accountBalances.tfsa + accountBalances.rrsp === equities + bonds + undeployedCash` across returns, withdrawals, and cash-reserve refills in both monthly and daily loops.
  - Keep `simulator.test.ts` using its own `TEST_PARAMS` fixture rather than relying on personal account balances in [`simulation.config.json`](simulation.config.json) (which may be `0` or customized).
  - Keep `recordTransactions` opt-in (`SimulateCohortOptions`) so `runHistoricalGauntlet` and `compareStrategies` remain fast.
