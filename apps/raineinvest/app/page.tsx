import Link from 'next/link';
import Logo from '@components/Logo';
import { createClient } from '@supabase/supabase-js';
import { FREE_SIGNAL_DELAY_HOURS } from '@core/signal-access';
import LandingNavbar from '@components/LandingNavbar';
import PricingSlider from '@components/PricingSlider';
import { RISK_DISCLAIMER_SHORT } from '@lib/terms';
import { formatR, MIN_SCORED_FOR_JUDGEMENT, summarizeTrackRecord } from '@core/track-record';
import { supabaseServer } from '@lib/supabase-server';

export const dynamic = 'force-dynamic';

function parseAnalysisText(text: string | null) {
  if (!text) return { tier: null, structure: null, strategy: null, content: '' };

  let content = text;
  
  // Clean up any agent prefix like [SWING] or [SCALP]
  content = content.replace(/^\[.*?\]\s*/, '');

  let tier = null;
  const tierMatch = content.match(/^\[(.*?-Tier)\]/);
  if (tierMatch) {
    tier = tierMatch[1];
    content = content.replace(/^\[(.*?-Tier)\]\s*/, '');
  }

  let structure = null;
  let strategy = null;
  const structMatch = content.match(/^\[(.*?) (?:->|→) (.*?)\]/);
  if (structMatch) {
    structure = structMatch[1];
    strategy = structMatch[2];
    content = content.replace(/^\[(.*?) (?:->|→) (.*?)\]\s*/, '');
  }

  // Remove pipes | and any leading/trailing dashes or colons
  content = content.replace(/\|/g, '').replace(/^[-:\s]+/, '').trim();
  content = content.replace(/\s{2,}/g, ' ');

  // Some agents put a whole sentence inside the [structure -> strategy] tag. A badge only
  // fits a short label; longer text goes back into the body instead of a squeezed column.
  const BADGE_MAX = 40;
  if ((structure && structure.length > BADGE_MAX) || (strategy && strategy.length > BADGE_MAX)) {
    content = [structure, content].filter(Boolean).join('. ');
    structure = null;
    strategy = null;
  }

  return { tier, structure, strategy, content };
}

function TrendBadge({ tier, structure, strategy }: { tier: string | null, structure: string | null, strategy: string | null }) {
  if (!tier && !structure && !strategy) return null;

  // Tier Colors
  let tierColor = '#9ca3af';
  let tierBg = 'rgba(156,163,175,0.1)';
  if (tier === 'S-Tier') {
    tierColor = '#fbbf24'; // amber-400
    tierBg = 'rgba(251,191,36,0.1)';
  } else if (tier === 'A-Tier') {
    tierColor = '#c084fc'; // purple-400
    tierBg = 'rgba(192,132,252,0.1)';
  } else if (tier === 'B-Tier') {
    tierColor = '#38bdf8'; // sky-400
    tierBg = 'rgba(56,189,248,0.1)';
  } else if (tier === 'C-Tier') {
    tierColor = '#f87171'; // red-400
    tierBg = 'rgba(248,113,113,0.1)';
  }

  return (
    <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' }}>
      {tier && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', background: tierBg, color: tierColor, padding: '4px 10px', borderRadius: '6px', fontSize: '12px', fontWeight: 800 }}>
          <span>{tier}</span>
        </div>
      )}
      {(structure || strategy) && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', background: 'rgba(255,255,255,0.05)', color: '#d1d5db', padding: '4px 10px', borderRadius: '6px', fontSize: '12px', fontWeight: 600 }}>
          {structure && <span>{structure}</span>}
          {structure && strategy && <span style={{ color: '#6b7280' }}>→</span>}
          {strategy && <span>{strategy}</span>}
        </div>
      )}
    </div>
  );
}

export default async function LandingPage() {
  const supabase = await supabaseServer();
  const { data: { user } } = await supabase.auth.getUser();
  const isLoggedIn = !!user;

  // Use Service Role key to bypass RLS so logged-out users can see the showcase signal
  // without us having to open the database to public anonymous scraping.
  const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  , { db: { schema: 'invest' } });

  // The hero shows the most recent published signal that free visitors may see, whatever its
  // outcome: showing only winners would misrepresent the record.
  const publicBefore = new Date(Date.now() - FREE_SIGNAL_DELAY_HOURS * 3_600_000).toISOString();
  const { data: latestSignals } = await supabaseAdmin
    .from('trade_opportunities')
    .select('symbol, side, status, entry_plan_json, ai_summary, r_multiple, published_at')
    .eq('edge_shadow', false) // shadow signals were never published
    .not('published_at', 'is', null)
    .lte('published_at', publicBefore)
    .order('published_at', { ascending: false })
    .limit(1);

  // Every published signal, wins and losses alike, for the public track record.
  const { data: publishedRows } = await supabaseAdmin
    .from('trade_opportunities')
    .select('status, r_multiple, published_at')
    .eq('edge_shadow', false)
    .not('published_at', 'is', null);
  const record = summarizeTrackRecord(publishedRows ?? []);
  const sinceLabel = record.since
    ? new Date(record.since).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    : null;

  const signal: any = latestSignals?.[0] || {
    symbol: 'NO SIGNAL YET',
    side: 'WAITING',
    status: 'STANDBY',
    entry_plan_json: { price: 'n/a' },
    r_multiple: null,
    published_at: null,
    ai_summary: 'Nothing has been published yet. A signal is only published when a setup passes the risk checks and its strategy has earned a track record.',
  };
  const signalR = signal.r_multiple === null || signal.r_multiple === undefined ? null : Number(signal.r_multiple);

  const displayStatus = signal.status === 'EXPIRED' ? 'NOT FILLED' :
                        signal.status === 'PENDING_APPROVAL' ? 'EVALUATING' :
                        signal.status;

  const statusColor = displayStatus === 'LOST' ? '#f87171' :
    displayStatus === 'APPROVED' || displayStatus === 'WON' ? '#4ade80' :
    displayStatus === 'ANALYSIS COMPLETE' ? '#c084fc' : '#38bdf8';

  return (
    <div className="min-h-screen flex flex-col bg-[#050505] text-gray-200 font-sans relative overflow-hidden">
      {/* Background Gradients */}
      <div 
        className="fixed inset-0 w-full h-full -z-10 pointer-events-none"
        style={{
          background: 'radial-gradient(circle at 15% 15%, rgba(37, 99, 235, 0.1) 0%, transparent 40%), radial-gradient(circle at 85% 85%, rgba(74, 222, 128, 0.05) 0%, transparent 40%)'
        }} 
      />

      {/* Floating Inset Navigation */}
      <LandingNavbar isLoggedIn={isLoggedIn} />

      <main className="flex-1 flex flex-col items-center px-6 py-10 w-full">

        {/* Hero Section */}
        <section className="w-full max-w-6xl flex flex-col md:flex-row items-center gap-12 md:gap-16 mb-24 md:mb-32 mt-8 md:mt-12">

          {/* Left Column: Copy & CTA */}
          <div className="flex-1 w-full flex flex-col items-center md:items-start text-center md:text-left">
            <div className="inline-block bg-sky-500/10 text-sky-400 px-4 py-1.5 rounded-full text-sm font-semibold mb-6 border border-sky-500/20">
              AI Trading Signals
            </div>
            <h1 className="text-5xl md:text-6xl lg:text-7xl font-extrabold leading-[1.1] mb-6 text-white tracking-tight">
              AI trade ideas,
              <span className="text-gray-400 block md:inline"> scored in public.</span>
            </h1>
            <p className="text-lg text-gray-400 leading-relaxed mb-10 max-w-lg">
              Our AI scans gold, forex, indices, stocks and crypto and publishes trade ideas with an entry, a stop loss and a target.
              Every published signal is scored after it closes, costs included, so you can judge the track record yourself. You decide which trades to take and place them with your own broker.
            </p>
            <div className="flex gap-4 flex-wrap justify-center md:justify-start">
              <Link href={isLoggedIn ? "/dashboard" : "/login"} className="bg-white text-black px-8 py-4 rounded-full text-base font-semibold flex items-center gap-2 hover:bg-gray-200 transition-colors">
                {isLoggedIn ? "Open your Dashboard" : "Get Started"}
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M5 12h14M12 5l7 7-7 7" /></svg>
              </Link>
            </div>
          </div>

          {/* Right Column: Dynamic Mockup pulling from DB */}
          <div className="flex-1 w-full flex justify-center mt-8 md:mt-0 perspective-1000">
            <div 
              className="w-full max-w-[450px] p-8 rounded-3xl border border-white/10 shadow-2xl"
              style={{
                background: 'linear-gradient(145deg, rgba(30,30,30,0.8) 0%, rgba(15,15,15,0.8) 100%)',
                boxShadow: '0 24px 64px rgba(0,0,0,0.4), inset 0 1px 0 rgba(255,255,255,0.1)',
                transform: 'rotateX(5deg) rotateY(-5deg)' // Reduced rotation slightly for better mobile viewing
              }}
            >
              <div className="flex justify-between items-center mb-6">
                <div className="text-sm text-gray-400 font-semibold">LATEST PUBLIC SIGNAL</div>
                <div className="px-3 py-1 rounded-full text-xs font-bold" style={{ background: `${statusColor}15`, color: statusColor }}>
                  {displayStatus || 'ACTIVE'}
                </div>
              </div>
              <div className="text-5xl font-extrabold text-white mb-2 tracking-tight">
                {signal.symbol}
              </div>
              <div className="text-2xl text-sky-400 font-semibold mb-8">
                {signal.side?.toUpperCase()} @ {signal.entry_plan_json?.price}
              </div>
              {signal.published_at && (
                <div className="text-sm text-gray-400 -mt-6 mb-6">
                  Published {new Date(signal.published_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC
                  {signalR !== null && record.enoughToJudge && <> · Result <span className={signalR > 0 ? 'text-green-400' : 'text-red-400'}>{formatR(signalR)}</span> after costs</>}
                </div>
              )}

              <div className="bg-[#0a0a0a] p-4 rounded-xl border border-white/5">
                <div className="text-xs text-gray-400 mb-3 font-semibold">WHAT THE AI SAID:</div>
                <TrendBadge {...parseAnalysisText(signal.ai_summary)} />
                <p className="text-sm text-gray-200 leading-relaxed m-0">
                  {parseAnalysisText(signal.ai_summary).content.slice(0, 150)}{parseAnalysisText(signal.ai_summary).content.length > 150 ? '...' : ''}
                </p>
              </div>
            </div>
          </div>

        </section>

        {/* Features / How it Works Box */}
        <section id="features" className="w-full max-w-6xl mb-24 md:mb-32">
          <div className="text-center mb-16 px-4">
            <h2 className="text-4xl font-extrabold text-white mb-4 tracking-tight">How it works</h2>
            <p className="text-gray-400 text-lg max-w-2xl mx-auto">
              Here is what happens before a signal reaches you, and after it closes.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6 px-4 md:px-0">
            <div className="bg-[#111] border border-white/5 rounded-3xl p-8 hover:bg-[#151515] transition-colors">
              <div className="text-3xl mb-4">👀</div>
              <h3 className="text-xl font-bold text-white mb-4">Step 1: It Watches</h3>
              <p className="text-gray-400 text-base leading-relaxed">
                You don't need to stare at charts all day. The AI scans the global markets (like gold, oil, and stocks) through the day and looks for setups worth a closer look.
              </p>
            </div>

            <div className="bg-[#111] border border-white/5 rounded-3xl p-8 hover:bg-[#151515] transition-colors">
              <div className="text-3xl mb-4">🧮</div>
              <h3 className="text-xl font-bold text-white mb-4">Step 2: It Calculates Risk</h3>
              <p className="text-gray-400 text-base leading-relaxed">
                Every signal comes with a stop loss and a target, and is only published when the possible reward is at least 1.5 times the risk after costs. Many signals still lose: the stop is there to limit the loss.
              </p>
            </div>

            <div className="bg-[#111] border border-white/5 rounded-3xl p-8 hover:bg-[#151515] transition-colors">
              <div className="text-3xl mb-4">🚀</div>
              <h3 className="text-xl font-bold text-white mb-4">Step 3: You Decide</h3>
              <p className="text-gray-400 text-base leading-relaxed">
                You get the signal on Telegram and the dashboard with its reasoning. If you want to take it, you place the trade yourself with your own broker, at a size you can afford to lose.
              </p>
            </div>
          </div>
        </section>

        {/* Public track record: every published signal, wins and losses alike */}
        <section id="track-record" className="w-full max-w-5xl mb-24 md:mb-32 px-4 md:px-0">
          <div className="text-center mb-12">
            <h2 className="text-4xl font-extrabold text-white mb-4 tracking-tight">Our track record, in public</h2>
            <p className="text-gray-400 text-lg max-w-2xl mx-auto">
              Every published signal is scored against real market prices after it closes, with spread and slippage taken off.
              Losses stay on the record, and nothing is hand-picked.
            </p>
          </div>

          {record.enoughToJudge ? (
            <>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
                {[
                  { label: 'Signals published', value: String(record.published) },
                  { label: 'Scored (reached entry)', value: String(record.scored) },
                  { label: 'Wins / losses', value: `${record.wins} / ${record.losses}` },
                  { label: 'Total result after costs', value: formatR(record.totalR) },
                ].map((stat) => (
                  <div key={stat.label} className="bg-[#0a0a0a] border border-white/10 rounded-2xl p-6">
                    <div className="text-3xl font-extrabold text-white mb-1">{stat.value}</div>
                    <div className="text-sm text-gray-400">{stat.label}</div>
                  </div>
                ))}
              </div>
              <p className="text-gray-500 text-sm leading-relaxed">
                {sinceLabel ? <>Since {sinceLabel}. </> : null}
                {record.notFilled} signal{record.notFilled === 1 ? '' : 's'} closed without reaching entry and {record.open} {record.open === 1 ? 'is' : 'are'} still open; those are not counted as wins or losses.
                R is the result as a multiple of the risk taken: -1R means the stop loss was hit. These are hypothetical results of trading each signal exactly as published, not what any customer earned.
                Past results do not guarantee future results.
              </p>
            </>
          ) : (
            <div className="bg-[#0a0a0a] border border-white/10 rounded-2xl p-8">
              <div className="flex items-baseline justify-between gap-4 mb-3">
                <div className="text-white font-bold text-lg">Building the record</div>
                <div className="text-gray-400 text-sm">{record.scored} of {MIN_SCORED_FOR_JUDGEMENT} signals scored</div>
              </div>
              <div className="w-full h-2 rounded-full bg-white/5 mb-5 overflow-hidden">
                <div className="h-full bg-sky-400 rounded-full" style={{ width: `${Math.min(100, (record.scored / MIN_SCORED_FOR_JUDGEMENT) * 100)}%` }} />
              </div>
              <p className="text-gray-400 text-sm leading-relaxed">
                A handful of trades says little about a strategy, in either direction. We&apos;ll publish the full record here, wins and losses alike,
                once {MIN_SCORED_FOR_JUDGEMENT} published signals have reached entry and been scored. Until then, judge each signal on its own reasoning,
                and remember that past results never guarantee future ones.
              </p>
            </div>
          )}
        </section>

        {/* Pricing Grid */}
        <section id="pricing" className="w-full max-w-5xl mb-24 md:mb-32">
          <div className="text-center mb-16 px-4">
            <h2 className="text-4xl font-extrabold text-white mb-4 tracking-tight">Pick your plan</h2>
            <p className="text-gray-400 text-lg">Start simple, upgrade when you're ready.</p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-8 px-4 md:px-0">
            {/* Free Tier */}
            <div className="bg-[#0a0a0a] border border-white/10 rounded-3xl p-8 md:p-10 flex flex-col">
              <div className="text-xl font-bold text-white mb-4">Free</div>
              <div className="text-5xl font-extrabold text-white mb-4 tracking-tight">$0</div>
              <p className="text-gray-400 text-base mb-8">See the signals and the scored track record, a few hours after they are published.</p>

              <ul className="flex-1 flex flex-col gap-4 text-gray-200 mb-10">
                <li className="flex items-center gap-3">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2"><path d="M20 6L9 17l-5-5" /></svg>
                  Telegram alert for every published signal
                </li>
                <li className="flex items-center gap-3">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2"><path d="M20 6L9 17l-5-5" /></svg>
                  Full signals on the dashboard a few hours later
                </li>
                <li className="flex items-center gap-3">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#4ade80" strokeWidth="2"><path d="M20 6L9 17l-5-5" /></svg>
                  Public, cost-adjusted track record
                </li>
              </ul>

              <Link href="/login" className="bg-white/5 hover:bg-white/10 border border-white/10 text-white py-4 px-6 rounded-full text-center text-base font-semibold transition-colors">
                Get Started for Free
              </Link>
            </div>

            {/* Alpha Tier (Dynamic Slider) */}
            <PricingSlider isLoggedIn={isLoggedIn} />
          </div>
        </section>

        {/* Roadmap: plans, not promises */}
        <section id="roadmap" className="w-full max-w-5xl mb-24 md:mb-32 px-4 md:px-0">
          <div className="text-center mb-12">
            <h2 className="text-4xl font-extrabold text-white mb-4 tracking-tight">Where we&apos;re going</h2>
            <p className="text-gray-400 text-lg max-w-2xl mx-auto">
              Here&apos;s what we&apos;re building towards, in the order we plan to tackle it. Each step depends on testing and, for managed accounts, regulatory approval, so we&apos;ll share news as each one is ready.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {[
              {
                stage: 'Now',
                title: 'Signals you trade yourself',
                items: ['AI trade ideas with entry, stop and target', 'Every signal scored in public, costs included', 'Free plan, and Pro Signals for real-time alerts'],
              },
              {
                stage: 'Next',
                title: 'More markets, more evidence',
                items: ['More markets and timeframes', 'Rule-based strategies tested in public before they are published', 'Deeper track record by market and strategy'],
              },
              {
                stage: 'Later',
                title: 'Managed accounts',
                items: ['Accounts we trade on your behalf', 'Only once we hold the required licence from the Securities and Exchange Commission, Ghana', 'Not available today, and we take no deposits for it'],
              },
            ].map((col) => (
              <div key={col.stage} className="bg-[#111] border border-white/5 rounded-3xl p-8">
                <div className="text-sm font-bold text-sky-400 mb-2 uppercase tracking-wide">{col.stage}</div>
                <h3 className="text-xl font-bold text-white mb-4">{col.title}</h3>
                <ul className="flex flex-col gap-3 text-gray-400 text-base list-disc pl-5">
                  {col.items.map((item) => <li key={item}>{item}</li>)}
                </ul>
              </div>
            ))}
          </div>
        </section>

      </main>

      {/* Footer */}
      <footer className="border-t border-white/5 py-12 px-6 flex flex-col items-center gap-6 text-center">
        <Logo />
        <div className="flex flex-wrap justify-center gap-6 text-sm text-gray-400 font-medium">
          <Link href="/docs" className="hover:text-white transition-colors">API Documentation</Link>
          <Link href="/login" className="hover:text-white transition-colors">Client Login</Link>
          <Link href="/terms" className="hover:text-white transition-colors">Terms and Risk Disclosure</Link>
        </div>
        <p className="max-w-3xl text-gray-500 text-xs leading-relaxed">
          <strong className="text-gray-400">Risk warning:</strong> {RISK_DISCLAIMER_SHORT}
        </p>
        <div className="text-gray-600 text-sm mt-4">
          © {new Date().getFullYear()} RaineInvest. Developed by Rainesoft Solutions.
        </div>
      </footer>
    </div>
  );
}