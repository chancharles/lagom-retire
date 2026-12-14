import type {
  CashReserveMode,
  DeploymentStrategy,
  MarketTimingStrategy,
  RebalanceMode,
  WithdrawalStrategy,
} from './types';

export interface StrategyDoc {
  title: string;
  tagline: string;
  howItWorks: string[];
  pros: string;
  cons: string;
  bestFor: string;
}

export interface SimpleDoc {
  title: string;
  tagline: string;
  summary: string;
}

export const WITHDRAWAL_STRATEGY_DOCS: Record<WithdrawalStrategy, StrategyDoc> = {
  fixed: {
    title: 'Fixed Inflation-Adjusted Spending',
    tagline: 'Constant real lifestyle every year, regardless of market swings.',
    howItWorks: [
      'Withdraws 100% of your inflation-adjusted base spending every month (net of any CPP/OAS and other pension income).',
      'Under Dynamic Bucket mode, draws from the investable portfolio first and keeps the 5-year cash reserve as a last-resort backstop.',
      'Under Spend-First mode, drains the 5-year cash reserve in Years 1–5 before touching investments.',
    ],
    pros: 'Predictable monthly budget; mirrors the classic 4%-rule stress test.',
    cons: 'Forces selling equities during bear markets once cash is untouched or exhausted, lowering survival in severe crashes/stagflation.',
    bestFor: 'Baseline stress-testing inflexible essential expenses.',
  },
  cash_bucket: {
    title: '5-Yr Cash-Bucket Volatility Shield',
    tagline: 'Spend cash during bear markets; refill cash when markets recover.',
    howItWorks: [
      'Monitors S&P 500 drawdown from its prior peak during your retirement.',
      'Whenever equities are down ≥10% from peak, living expenses come out of your 5-year cash reserve instead of selling depressed stocks.',
      'Once the market recovers within 3% of its peak (≥ -3%), gradually refills the cash reserve toward 5 years of real spending (up to 1/36 of target per month).',
    ],
    pros: 'Preserves equity share count through multi-year bear markets without forcing lifestyle cuts.',
    cons: 'Carries cash yield drag during long bull markets; extreme multi-decade crises can still exhaust the bucket.',
    bestFor: 'Retirees holding a dedicated 3–5 year cash reserve who want stable spending.',
  },
  guardrails: {
    title: 'Dynamic Guardrails',
    tagline: 'Trim discretionary spending in deep downturns; spend slightly more in booms.',
    howItWorks: [
      'Re-evaluates total inflation-adjusted wealth at the start of each retirement year (after Year 1).',
      'If real wealth drops below 80% of starting wealth, trims spending by 15% (e.g., $70K → $59.5K real) until wealth recovers.',
      'If real wealth climbs above 115% of starting wealth, raises spending by +5% ($70K → $73.5K real).',
    ],
    pros: 'Materially boosts 40-year survival rates by slowing withdrawals right when sequence risk is highest.',
    cons: 'Requires willingness to cut discretionary expenses (travel, hobbies) during bad markets.',
    bestFor: 'Retirees with 10–20% flexible discretionary budget.',
  },
  cash_bucket_guardrails: {
    title: 'Cash-Bucket Shield + Dynamic Guardrails',
    tagline: 'Two-layer defense combining volatility shielding with adaptive spending.',
    howItWorks: [
      'Draws from the 5-year cash reserve whenever the S&P 500 is down ≥10% from peak, and refills within 3% of highs.',
      'Additionally checks total real wealth annually: trims spending by 15% if real wealth falls below 80% of starting wealth, or nudges +5% above 115%.',
    ],
    pros: 'Strongest 40-year survival rate and downside protection against both sharp crashes and prolonged stagflation.',
    cons: 'Combines modest cash drag with occasional temporary spending trims.',
    bestFor: 'Maximizing 40-year runway certainty with no workplace pension.',
  },
};

export const CASH_RESERVE_MODE_DOCS: Record<CashReserveMode, SimpleDoc> = {
  dynamic_bucket: {
    title: 'Dynamic Bucket',
    tagline: 'Hold the 5-year reserve as a permanent downturn buffer.',
    summary:
      'In Cash-Bucket strategies, the reserve is spent only during ≥10% market drawdowns and refilled on recovery. In Fixed/Guardrails strategies, it stays invested at cash yield as an emergency last-resort backstop.',
  },
  spend_first: {
    title: 'Spend First (Years 1–5)',
    tagline: 'Burn cash first while investments compound untouched.',
    summary:
      'Covers 100% of living expenses from the 5-year cash reserve during Years 1–5 so your investable accounts never sell a single share early on. Switches to portfolio withdrawals once the cash reserve hits $0.',
  },
};

export const DEPLOYMENT_STRATEGY_DOCS: Record<DeploymentStrategy, SimpleDoc> = {
  lump_sum: {
    title: 'Lump Sum to Target Allocation',
    tagline: 'Adjust from Current Allocation to Target Equity % on Day 1 (or after a configurable wait).',
    summary:
      'Buys or sells on Day 1 — or after a configurable 0–6 month initial wait (default 0 mos) — to reach your Target Equity / Cash split immediately. Highest historical median wealth, with greater sensitivity to an immediate Year-1 crash.',
  },
  all_cash: {
    title: 'Hold Current Allocation (Stay Put)',
    tagline: 'Sit on your Current Allocation until an exit or market-timing rule fires.',
    summary:
      'Holds your starting Current Allocation (Equity / Cash) untouched with no Day 1 trades or automatic rebalancing. Under Stay Invested (Buy & Hold), it stays put; when paired with Sell at -X% ATH → Buy Back, it holds until a market drop triggers the exit/buy-back cycle up to your Target Allocation.',
  },
  dca: {
    title: 'Time-Based DCA to Target Allocation',
    tagline: 'Adjust to Initial Equity Allocation on Day 1 (or after a configurable wait), then phase evenly to Target Equity %.',
    summary:
      'Adjusts to your configurable Initial Equity Allocation on Day 1 — or after a configurable 0–6 month initial wait (default 0 mos) — then phases the remaining gap to your Target Equity Allocation in equal tranches at your chosen step frequency (monthly to annually) over your DCA window (6–48 mos), holding non-equity funds in Cash.',
  },
  drawdown_tranches: {
    title: 'DCA + Dip Acceleration to Target Allocation',
    tagline: 'Adjust to Initial Equity Allocation on Day 1 (or after a configurable wait); DCA to Target + accelerate on dips.',
    summary:
      'Adjusts to your configurable Initial Equity Allocation (default 40%) on Day 1 — or after a configurable 0–6 month initial wait (default 0 mos) — then phases the remaining gap to Target Equity % at your chosen step frequency (monthly to annually) over your Dip-Accel window (6–48 mos), while immediately accelerating extra buys on drawdowns from the local peak (-10% invests 1/3, -20% invests 1/2, and -30% invests 100% of the remaining equity gap). When paired with Sell -N% ATH → Timed Re-Entry, the exit rule is deferred until deployment finishes (either all dip tiers trigger or the Dip-Accel window ends), then arms for the rest of retirement.',
  },
};

export const MARKET_TIMING_STRATEGY_DOCS: Record<MarketTimingStrategy, SimpleDoc> = {
  buy_and_hold: {
    title: 'Stay Invested (Buy & Hold)',
    tagline: 'Remain invested through market drawdowns and follow your allocation rules.',
    summary:
      'Never exits equities based on index drawdown. Relies on your withdrawal rule, 5-year cash reserve, and rebalancing to weather bear markets.',
  },
  drawdown_exit: {
    title: 'Sell -N% ATH → Timed Re-Entry',
    tagline: 'Sell all equities on a configurable peak/ATH drop; buy back up to Target Allocation after N months.',
    summary:
      'Monitors drawdown from the selected index peak. Whenever it drops by your chosen trigger (default -10%), sells 100% of equities into cash (earning cash yield) for your chosen wait window (1–36 months), then buys back up to your Target Equity Allocation in equal tranches over your buy-back spread (1–24 months; default 1 mo lump sum) at your chosen step frequency (monthly to annually). The sell trigger is paused during both the wait window and all buy-back spread tranches, so a downturn mid-buy-back will not interrupt or re-sell before the spread finishes. Once the final tranche completes, All-Time High mode re-arms after the index recovers above the -N% threshold, whereas Peak Since Entry resets the reference peak to that final re-entry close and re-arms immediately. When paired with DCA + Dip Acceleration, the exit rule stays deferred until initial deployment completes so dip buys execute uninterrupted, then arms for the remainder of retirement.',
  },
  dip_buy_ath_sell: {
    title: 'Dip Buy (-15/-30/-40%) → ATH Sell (+15/+30/+40%)',
    tagline: 'Hold cash; buy crashes in tranches up to Target Allocation and take profit above prior peak.',
    summary:
      'Invests 20% of deployable cash at -15% from peak, 40% at -30%, and the remaining amount at -40% up to your Target Equity Allocation. On recovery above the pre-dip peak, sells 20% of equities at +15%, 30% at +30%, and everything at +40%. A partial sell followed by a new -15% drop starts a fresh buy cycle from the new peak.',
  },
};

export const REBALANCE_MODE_DOCS: Record<RebalanceMode, SimpleDoc> = {
  annual: {
    title: 'Annual Rebalance',
    tagline: 'Reset Equities / Cash back to Target Allocation once every 12 months.',
    summary:
      'At the end of every 12th month, trims whichever sleeve grew overweight and buys the underweight sleeve to restore your Target Equity / Cash split (e.g., 75/25). Does not touch your 5-year cash reserve.',
  },
  threshold: {
    title: '5% Drift Band',
    tagline: 'Rebalance whenever equity weight drifts > ±5% from Target Allocation.',
    summary:
      'Checks your active Equities / Cash ratio each step (daily in Daily mode, monthly in Monthly mode) and immediately rebalances back to your Target Equity % whenever equity weight drifts more than 5 percentage points above or below target.',
  },
  none: {
    title: 'No Rebalancing',
    tagline: 'Let Equities and Cash drift freely with market returns.',
    summary:
      'Never shifts money between Equities and Cash after initial deployment. During long bull markets, equity weight naturally climbs above your initial target.',
  },
};
