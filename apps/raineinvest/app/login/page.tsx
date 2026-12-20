'use client';

import { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { supabase } from '@lib/supabase';
import { Terminal, ArrowRight, Loader2 } from 'lucide-react';
import Link from 'next/link';
import Logo from '@components/Logo';
import { RISK_DISCLAIMER_SHORT, TERMS_VERSION } from '@lib/terms';
import Turnstile, { TURNSTILE_SITE_KEY, resetTurnstile } from '@components/Turnstile';

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isLogin, setIsLogin] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState('');
  const onTurnstileToken = useCallback((token: string) => setTurnstileToken(token), []);

  useEffect(() => {
    const checkAuth = async () => {
      const { data } = await supabase.auth.getSession();
      if (data?.session) {
        router.push('/dashboard');
      }
    };
    checkAuth();
  }, [router]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');
    setSuccess('');

    // Supabase Auth's CAPTCHA (Turnstile) checks this token on sign-in and sign-up. A token
    // works once, so the widget is reset after every attempt (finally block).
    const captchaToken = turnstileToken || undefined;
    try {
      if (TURNSTILE_SITE_KEY && !captchaToken) {
        throw new Error('Please complete the bot check.');
      }
      if (isLogin) {
        const { error: signInError } = await supabase.auth.signInWithPassword({
          email,
          password,
          options: { captchaToken },
        });
        if (signInError) throw signInError;
        // Accounts created on another Rainesoft app (shared Supabase auth) join RaineInvest on first login.
        const { error: ensureError } = await supabase.rpc('ensure_user');
        if (ensureError) console.error('ensure_user failed:', ensureError.message);
        router.refresh();
        router.push('/dashboard');
      } else {
        if (!acceptedTerms) {
          throw new Error('Please accept the Terms of Service and Risk Disclosure to create an account.');
        }
        const { error: signUpError } = await supabase.auth.signUp({
          email,
          password,
          options: {
            captchaToken,
            emailRedirectTo: `${window.location.origin}/auth/callback?next=/dashboard`,
            // Tags the signup so the database creates a RaineInvest account (invest.users) for it.
            // The terms version and time are kept with the account as a record of consent.
            data: { app: 'raineinvest', terms_version: TERMS_VERSION, terms_accepted_at: new Date().toISOString() },
          },
        });
        if (signUpError) throw signUpError;
        setSuccess('Check your email to confirm your account, or login directly.');
        setIsLogin(true);
      }
    } catch (err: any) {
      console.error("Login Error Caught:", err);
      setError(err.message || 'An error occurred during authentication.');
    } finally {
      setTurnstileToken('');
      resetTurnstile();
      setLoading(false);
    }
  };

  return (
    <div
      style={{
        minHeight: '100vh',
        backgroundColor: '#050505',
        color: '#e5e7eb',
        fontFamily: 'system-ui, -apple-system, sans-serif',
        display: 'flex',
        flexDirection: 'column',
        position: 'relative',
        overflow: 'hidden',
      }}
    >
      {/* Background Gradients (Matches Landing Page) */}
      <div style={{
        position: 'fixed', top: 0, left: 0, width: '100%', height: '100%',
        background: 'radial-gradient(circle at 15% 15%, rgba(37, 99, 235, 0.1) 0%, transparent 40%), radial-gradient(circle at 85% 85%, rgba(74, 222, 128, 0.05) 0%, transparent 40%)',
        zIndex: 0, pointerEvents: 'none'
      }} />

      {/* Floating Header */}
      <div style={{ padding: '24px', display: 'flex', justifyContent: 'center', zIndex: 10 }}>
        <nav style={{
          display: 'flex', justifyContent: 'center', alignItems: 'center',
          background: 'rgba(20, 20, 20, 0.6)', backdropFilter: 'blur(16px)',
          border: '1px solid rgba(255,255,255,0.05)', borderRadius: '100px',
          padding: '12px 32px', width: '100%', maxWidth: '1200px',
          boxShadow: '0 8px 32px rgba(0,0,0,0.4)'
        }}>
          <Link href="/" style={{ textDecoration: 'none' }}>
            <Logo />
          </Link>
        </nav>
      </div>

      <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px', zIndex: 10 }}>
        {/* Main Card */}
        <div
          style={{
            width: '100%',
            maxWidth: '420px',
            padding: '40px',
            background: 'linear-gradient(145deg, rgba(30,30,30,0.8) 0%, rgba(15,15,15,0.8) 100%)',
            backdropFilter: 'blur(16px)',
            border: '1px solid rgba(255, 255, 255, 0.1)',
            borderRadius: '24px',
            boxShadow: '0 24px 64px rgba(0,0,0,0.4), inset 0 1px 0 rgba(255,255,255,0.1)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '32px' }}>
            <div
              style={{
                padding: '12px',
                backgroundColor: 'rgba(56, 189, 248, 0.1)',
                borderRadius: '12px',
                border: '1px solid rgba(56, 189, 248, 0.2)',
              }}
            >
              <Terminal size={32} color="#38bdf8" />
            </div>
          </div>

          <h2
            style={{
              fontSize: '28px',
              fontWeight: 800,
              textAlign: 'center',
              marginBottom: '8px',
              letterSpacing: '-1px',
              color: '#fff'
            }}
          >
            {isLogin ? 'Access the Vault' : 'Initialize Account'}
          </h2>
          <p
            style={{
              color: '#9ca3af',
              textAlign: 'center',
              marginBottom: '32px',
              fontSize: '15px',
            }}
          >
            {isLogin
              ? 'Authenticate to view the immutable ledger.'
              : 'Join RaineInvest for real-time alpha signals.'}
          </p>

          {error && (
            <div
              style={{
                padding: '12px 16px',
                backgroundColor: 'rgba(239, 68, 68, 0.1)',
                borderLeft: '4px solid #ef4444',
                borderRadius: '8px',
                marginBottom: '24px',
                fontSize: '14px',
                color: '#fca5a5',
              }}
            >
              {error}
            </div>
          )}

          {success && (
            <div
              style={{
                padding: '12px 16px',
                backgroundColor: 'rgba(34, 197, 94, 0.1)',
                borderLeft: '4px solid #22c55e',
                borderRadius: '8px',
                marginBottom: '24px',
                fontSize: '14px',
                color: '#86efac',
              }}
            >
              {success}
            </div>
          )}

          <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
            <div>
              <label
                htmlFor="email"
                style={{
                  display: 'block',
                  fontSize: '13px',
                  fontWeight: 600,
                  marginBottom: '8px',
                  color: '#9ca3af',
                }}
              >
                INSTITUTIONAL EMAIL
              </label>
              <input
                id="email"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="operator@fund.com"
                style={{
                  width: '100%',
                  padding: '14px 16px',
                  backgroundColor: '#0a0a0a',
                  border: '1px solid rgba(255, 255, 255, 0.1)',
                  borderRadius: '12px',
                  color: 'white',
                  fontSize: '15px',
                  outline: 'none',
                  transition: 'border-color 0.2s',
                }}
                onFocus={(e) => (e.target.style.borderColor = '#38bdf8')}
                onBlur={(e) => (e.target.style.borderColor = 'rgba(255, 255, 255, 0.1)')}
              />
            </div>

            <div>
              <label
                htmlFor="password"
                style={{
                  display: 'block',
                  fontSize: '13px',
                  fontWeight: 600,
                  marginBottom: '8px',
                  color: '#9ca3af',
                }}
              >
                PASSPHRASE
              </label>
              <input
                id="password"
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                style={{
                  width: '100%',
                  padding: '14px 16px',
                  backgroundColor: '#0a0a0a',
                  border: '1px solid rgba(255, 255, 255, 0.1)',
                  borderRadius: '12px',
                  color: 'white',
                  fontSize: '15px',
                  outline: 'none',
                  transition: 'border-color 0.2s',
                }}
                onFocus={(e) => (e.target.style.borderColor = '#38bdf8')}
                onBlur={(e) => (e.target.style.borderColor = 'rgba(255, 255, 255, 0.1)')}
              />
              
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '8px' }}>
                <Link 
                  href="/forgot-password"
                  style={{
                    color: '#38bdf8',
                    fontSize: '13px',
                    textDecoration: 'none',
                    fontWeight: 500,
                  }}
                >
                  Forgot Password?
                </Link>
              </div>
            </div>

            {!isLogin && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                <p
                  role="note"
                  style={{
                    margin: 0, padding: '12px 14px', fontSize: '13px', lineHeight: 1.5,
                    color: '#fde68a', backgroundColor: 'rgba(245, 158, 11, 0.1)',
                    border: '1px solid rgba(245, 158, 11, 0.35)', borderRadius: '10px',
                  }}
                >
                  <strong>Risk warning:</strong> {RISK_DISCLAIMER_SHORT}
                </p>
                <label style={{ display: 'flex', gap: '10px', alignItems: 'flex-start', fontSize: '13px', color: '#d1d5db', lineHeight: 1.5, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    required
                    checked={acceptedTerms}
                    onChange={(e) => setAcceptedTerms(e.target.checked)}
                    style={{ marginTop: '3px', width: '16px', height: '16px', flexShrink: 0 }}
                  />
                  <span>
                    I have read and agree to the{' '}
                    <Link href="/terms" target="_blank" style={{ color: '#38bdf8' }}>Terms of Service and Risk Disclosure</Link>.
                    I understand RaineInvest only publishes signals, that I place and am responsible for my own trades,
                    and that past results do not guarantee future results.
                  </span>
                </label>
              </div>
            )}

            <Turnstile onToken={onTurnstileToken} />

            <button
              type="submit"
              disabled={loading || (!!TURNSTILE_SITE_KEY && !turnstileToken) || (!isLogin && !acceptedTerms)}
              style={{
                width: '100%',
                marginTop: '16px',
                padding: '16px',
                backgroundColor: '#fff',
                color: '#000',
                border: 'none',
                borderRadius: '100px',
                fontSize: '15px',
                fontWeight: 600,
                cursor: loading ? 'not-allowed' : 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                transition: 'opacity 0.2s',
                opacity: loading ? 0.7 : 1,
              }}
              onMouseOver={(e) => {
                if (!loading) e.currentTarget.style.opacity = '0.9';
              }}
              onMouseOut={(e) => {
                if (!loading) e.currentTarget.style.opacity = '1';
              }}
            >
              {loading ? (
                <Loader2 className="animate-spin" size={20} />
              ) : isLogin ? (
                <>
                  Unlock Ledger <ArrowRight size={18} />
                </>
              ) : (
                <>
                  Initialize Profile <ArrowRight size={18} />
                </>
              )}
            </button>
          </form>

          <div style={{ marginTop: '32px', textAlign: 'center' }}>
            <button
              type="button"
              onClick={() => {
                setIsLogin(!isLogin);
                setError('');
                setSuccess('');
              }}
              style={{
                background: 'none',
                border: 'none',
                color: '#9ca3af',
                fontSize: '14px',
                cursor: 'pointer',
                textDecoration: 'none',
              }}
              onMouseOver={(e) => (e.currentTarget.style.color = '#fff')}
              onMouseOut={(e) => (e.currentTarget.style.color = '#9ca3af')}
            >
              {isLogin
                ? "Don't have an account? Create one."
                : 'Already an operator? Authenticate here.'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
