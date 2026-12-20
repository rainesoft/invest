'use client';

import { Suspense, useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { Loader2 } from 'lucide-react';
import { supabase } from '@lib/supabase';
import Logo from '@components/Logo';
import { RISK_DISCLAIMER_SHORT, TERMS_VERSION } from '@lib/terms';

// Signed-in users who haven't accepted the current terms version are sent here by the
// middleware (accounts created before the terms existed, accounts that joined from another
// Rainesoft app, or after the terms change). Acceptance is stored like at signup: auth user
// metadata terms_version / terms_accepted_at.

/** Only same-site paths, so the redirect can't be pointed at another site. */
function safeNext(raw: string | null): string {
  return raw && raw.startsWith('/') && !raw.startsWith('//') ? raw : '/dashboard';
}

function AcceptTerms() {
  const router = useRouter();
  const next = safeNext(useSearchParams().get('next'));
  const [accepted, setAccepted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const checkSignedIn = async () => {
      const { data } = await supabase.auth.getUser();
      if (!data.user) router.replace('/login');
    };
    checkSignedIn();
  }, [router]);

  const accept = async () => {
    setSaving(true);
    setError('');
    const { error: updateError } = await supabase.auth.updateUser({
      data: { terms_version: TERMS_VERSION, terms_accepted_at: new Date().toISOString() },
    });
    if (updateError) {
      setError(updateError.message || 'Could not save your answer. Please try again.');
      setSaving(false);
      return;
    }
    router.refresh();
    router.replace(next);
  };

  return (
    <div className="min-h-screen bg-[#050505] text-gray-200 flex flex-col">
      <header className="flex justify-center p-6">
        <Link href="/" aria-label="RaineInvest home"><Logo /></Link>
      </header>
      <main className="flex-1 flex items-center justify-center px-6 pb-16">
        <div className="w-full max-w-lg rounded-3xl border border-white/10 bg-[#111] p-8">
          <h1 className="text-2xl font-bold text-white mb-2">Our terms have been updated</h1>
          <p className="text-gray-400 mb-6">
            Please read and accept the Terms of Service and Risk Disclosure to keep using RaineInvest.
          </p>

          <div className="rounded-xl border border-amber-500/35 bg-amber-500/10 p-4 text-sm text-amber-100 leading-relaxed mb-6">
            <strong className="text-amber-300">Risk warning:</strong> {RISK_DISCLAIMER_SHORT}
          </div>

          {error && (
            <div className="rounded-lg border-l-4 border-red-500 bg-red-500/10 p-3 text-sm text-red-300 mb-4">{error}</div>
          )}

          <label className="flex gap-3 items-start text-sm text-gray-300 leading-relaxed mb-6 cursor-pointer">
            <input
              type="checkbox"
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
              className="mt-1 h-4 w-4 shrink-0"
            />
            <span>
              I have read and agree to the{' '}
              <Link href="/terms" target="_blank" className="text-sky-400 underline">Terms of Service and Risk Disclosure</Link>.
              I understand RaineInvest only publishes signals, that I place and am responsible for my own trades,
              and that past results do not guarantee future results.
            </span>
          </label>

          <button
            type="button"
            onClick={accept}
            disabled={!accepted || saving}
            className="w-full rounded-full bg-white text-black py-3 font-semibold flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {saving ? <Loader2 className="animate-spin" size={18} /> : 'Accept and continue'}
          </button>
        </div>
      </main>
    </div>
  );
}

export default function AcceptTermsPage() {
  return (
    <Suspense fallback={null}>
      <AcceptTerms />
    </Suspense>
  );
}
