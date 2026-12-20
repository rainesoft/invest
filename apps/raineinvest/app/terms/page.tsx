import Link from 'next/link';
import type { Metadata } from 'next';
import Logo from '@components/Logo';
import { FREE_SIGNAL_DELAY_HOURS, RISK_DISCLAIMER_SHORT, TERMS_VERSION } from '@lib/terms';
import { PRO_PLAN_NAME, PRO_PRICE_USD } from '@lib/pricing';

export const metadata: Metadata = {
  title: 'Terms of Service and Risk Disclosure | RaineInvest',
  description: 'The terms for using RaineInvest, and the risks of trading on its signals.',
};

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section id={id} className="mb-10 scroll-mt-24">
      <h2 className="text-2xl font-bold text-white mb-4">{title}</h2>
      <div className="flex flex-col gap-3 text-gray-300 leading-relaxed">{children}</div>
    </section>
  );
}

export default function TermsPage() {
  return (
    <div className="min-h-screen bg-[#050505] text-gray-200">
      <header className="flex justify-center p-6">
        <Link href="/" aria-label="RaineInvest home"><Logo /></Link>
      </header>

      <main className="mx-auto max-w-3xl px-6 pb-24">
        <h1 className="text-4xl font-extrabold text-white mb-2 tracking-tight">Terms of Service and Risk Disclosure</h1>
        <p className="text-gray-500 mb-8">Version {TERMS_VERSION}</p>

        <div className="mb-10 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-6">
          <p className="font-bold text-amber-300 mb-2">Risk warning</p>
          <p className="text-amber-100 leading-relaxed">{RISK_DISCLAIMER_SHORT}</p>
        </div>

        <Section id="service" title="1. What RaineInvest is">
          <p>
            RaineInvest, operated by Rainesoft Solutions (&quot;we&quot;), publishes trade ideas
            (&quot;signals&quot;) for forex, metals, indices, stocks and crypto, produced by automated
            analysis and AI models. Each signal gives a direction, an entry, a stop loss and a take
            profit, with the reasoning behind it.
          </p>
          <p>
            Signals are general information for education and research. They are not personal
            financial, investment, tax or legal advice, and they do not take your finances, goals or
            experience into account. We are not acting as your broker, adviser or fund manager.
          </p>
        </Section>

        <Section id="own-trades" title="2. You place your own trades">
          <p>
            RaineInvest does not trade for you, hold your money for trading, or manage an account on
            your behalf. You decide whether to act on a signal, which broker you use, how much you
            trade and when you exit. Every trade you place is your own decision and your own
            responsibility.
          </p>
          <p>
            Check every signal yourself before you trade. Prices move fast: by the time you read a
            signal, its entry may no longer be available, and your broker&apos;s prices, spreads and
            fees may differ from ours.
          </p>
          <p>
            Managed accounts, where we would trade for clients, are not offered. We will only offer
            them once we hold the licences they require.
          </p>
        </Section>

        <Section id="risk" title="3. Risk disclosure">
          <ul className="list-disc pl-6 flex flex-col gap-2">
            <li>Trading forex, CFDs, metals, indices and crypto carries a high risk of loss. Leverage magnifies both gains and losses, and you can lose more than you expect, or all of your money.</li>
            <li>Only trade with money you can afford to lose. Do not trade with borrowed money or money you need for living costs.</li>
            <li>Signals are often wrong. A stop loss may not protect you: in fast or thin markets, over weekends and around news, prices can jump past it.</li>
            <li>Automated and AI analysis can make mistakes, use bad data, or fail without warning.</li>
            <li>Crypto markets are lightly regulated and can be extremely volatile.</li>
            <li>Rules on trading these products, and on moving money abroad, differ by country. You are responsible for following the laws that apply to you.</li>
          </ul>
        </Section>

        <Section id="performance" title="4. Track record and performance">
          <p>
            The only performance figures we publish are from our scored track record: every published
            signal is scored against real market prices after it closes, net of estimated spread and
            slippage. These are hypothetical results. They show what would have happened if each
            signal had been traded exactly as published, not what any customer actually earned.
          </p>
          <p>
            Your results will differ because of when you enter, your broker&apos;s prices and fees,
            your position size and the signals you choose to take. Past results do not guarantee
            future results. We do not promise any profit, return or win rate, and nothing on this site,
            in our emails or in our Telegram channels should be read as such a promise.
          </p>
        </Section>

        <Section id="plans" title="5. Plans, billing and cancellation">
          <p>
            The free plan is free. Free accounts get a short Telegram alert without the trade levels
            and see full signals on the dashboard at least {FREE_SIGNAL_DELAY_HOURS} hours later.
            {' '}{PRO_PLAN_NAME} costs ${PRO_PRICE_USD} a month, charged in Ghana cedis at the
            exchange rate on the day of payment, and gives you every published signal as soon as it
            is published, on Telegram and the dashboard.
          </p>
          <p>
            If you pay by card, {PRO_PLAN_NAME} renews every 30 days on the same card until you cancel.
            If you pay another way (for example mobile money), your plan ends after 30 days unless you
            pay again. If a renewal fails, your account returns to the free plan. You can cancel at any
            time; you keep {PRO_PLAN_NAME} until the end of the period you paid for. Payments already
            made are not refunded, unless the law requires it.
          </p>
        </Section>

        <Section id="account" title="6. Your account">
          <ul className="list-disc pl-6 flex flex-col gap-2">
            <li>You must be at least 18, and allowed to trade these products where you live.</li>
            <li>Keep your login private. Signals are for your own use: do not resell or republish them.</li>
            <li>We may suspend or close accounts that break these terms or abuse the service.</li>
          </ul>
        </Section>

        <Section id="liability" title="7. Our responsibility">
          <p>
            The service is provided as it is. We do our best to keep it running and accurate, but we
            do not guarantee that signals, data or the site will be correct, complete or always
            available. As far as the law allows, we are not responsible for trading losses or other
            losses that come from using, or being unable to use, RaineInvest.
          </p>
        </Section>

        <Section id="changes" title="8. Changes to these terms">
          <p>
            We may update these terms. We will show the new version on this page, with a new version
            date, and ask you to accept important changes before you keep using the service.
          </p>
        </Section>

        <p className="text-gray-500 mt-12">
          <Link href="/" className="text-sky-400 hover:underline">Back to RaineInvest</Link>
        </p>
      </main>
    </div>
  );
}
