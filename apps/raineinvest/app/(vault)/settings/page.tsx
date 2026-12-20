'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { supabase } from '@lib/supabase';
import { useTheme } from '@components/ThemeProvider';
import { Moon, Sun, ShieldAlert, KeyRound, Save, Activity, Info, Lock } from 'lucide-react';
import toast from 'react-hot-toast';
import { PRO_PLAN_NAME } from '@lib/pricing';
import Turnstile, { TURNSTILE_SITE_KEY, resetTurnstile } from '@components/Turnstile';

const HintTooltip = ({ text }: { text: string }) => {
  const [show, setShow] = useState(false);
  return (
    <div
      style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', cursor: 'help' }}
      onMouseEnter={() => setShow(true)}
      onMouseLeave={() => setShow(false)}
    >
      <Info size={14} color="var(--text-secondary)" />
      {show && (
        <div style={{
          position: 'absolute',
          bottom: '100%',
          left: '50%',
          transform: 'translateX(-50%)',
          marginBottom: '8px',
          padding: '8px 12px',
          background: '#1f2937',
          color: '#f9fafb',
          fontSize: '12px',
          borderRadius: '6px',
          width: 'max-content',
          maxWidth: '250px',
          pointerEvents: 'none',
          zIndex: 50,
          textAlign: 'left',
          boxShadow: '0 4px 12px rgba(0,0,0,0.5)',
          border: '1px solid rgba(255,255,255,0.1)',
          lineHeight: '1.4'
        }}>
          {text}
        </div>
      )}
    </div>
  );
};

export default function SettingsPage() {
  const { theme, toggleTheme } = useTheme();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [subscription, setSubscription] = useState<any>(null);
  const [showBreakerModal, setShowBreakerModal] = useState(false);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [turnstileToken, setTurnstileToken] = useState('');
  const onTurnstileToken = useCallback((token: string) => setTurnstileToken(token), []);
  const [isChangingPassword, setIsChangingPassword] = useState(false);

  const [settings, setSettings] = useState({
    portfolio_capital: 0,
    risk_per_trade_pct: 0.01,
    max_portfolio_heat_pct: 0.10,
    max_drawdown_pct: 0.05,
    high_water_mark_equity: 0,
    max_spread_points: 50,
    max_volume_per_trade: 50,
    active_broker: 'ALPACA',
    alpaca_key: '',
    alpaca_secret: '',
    is_live_execution_enabled: false,
    auto_trade_enabled: false,
    sync_trailing_stops: false,
    auto_trade_tiers: [] as string[],
    telegram_chat_id: '',
    use_partial_profit_taking: true
  });

  useEffect(() => {
    fetch('/api/settings')
      .then(res => res.json())
      .then(data => {
        if (data.settings) {
          setSettings({
            portfolio_capital: data.settings.portfolio_capital ?? 0,
            risk_per_trade_pct: data.settings.risk_per_trade_pct || 0.01,
            max_portfolio_heat_pct: data.settings.max_portfolio_heat_pct || 0.10,
            max_drawdown_pct: data.settings.max_drawdown_pct || 0.05,
            high_water_mark_equity: data.settings.high_water_mark_equity || 0,
            max_spread_points: data.settings.max_spread_points || 50,
            max_volume_per_trade: data.settings.max_volume_per_trade || 50,
            active_broker: data.settings.active_broker || 'ALPACA',
            alpaca_key: data.settings.alpaca_key || '',
            alpaca_secret: data.settings.alpaca_secret || '',
            is_live_execution_enabled: data.settings.is_live_execution_enabled || false,
            auto_trade_enabled: data.settings.auto_trade_enabled || false,
            sync_trailing_stops: data.settings.sync_trailing_stops || false,
            auto_trade_tiers: data.settings.auto_trade_tiers || [],
            telegram_chat_id: data.settings.telegram_chat_id || '',
            use_partial_profit_taking: data.settings.use_partial_profit_taking !== false
          });
        }
        setLoading(false);
      })
      .catch(() => setLoading(false));

    fetch('/api/billing')
      .then(res => res.json())
      .then(data => {
        if (data.subscription) setSubscription(data.subscription);
      })
      .catch(console.error);
  }, []);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    const { name, value, type } = e.target;
    const checked = type === 'checkbox' ? (e.target as HTMLInputElement).checked : undefined;
    setSettings(prev => ({
      ...prev,
      [name]: type === 'checkbox' ? checked : value
    }));
  };

  const handleTierToggle = (tier: string) => {
    setSettings(prev => {
      const current = prev.auto_trade_tiers;
      const updated = current.includes(tier)
        ? current.filter(t => t !== tier)
        : [...current, tier];
      return { ...prev, auto_trade_tiers: updated };
    });
  };

  const toggleCancellation = async () => {
    if (!subscription) return;
    const newCancelState = !subscription.cancel_at_period_end;

    setSubscription({ ...subscription, cancel_at_period_end: newCancelState });
    toast.success(newCancelState ? 'Subscription will cancel at period end' : 'Subscription resumed');

    try {
      await fetch('/api/billing', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cancel: newCancelState })
      });
    } catch (e) {
      toast.error('Failed to update subscription');
      setSubscription({ ...subscription, cancel_at_period_end: !newCancelState });
    }
  };

  const handleTelegramConnect = async () => {
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'generate_telegram_link_token' })
      });
      const data = await res.json();
      if (data.success && data.token) {
        const botUsername = process.env.NEXT_PUBLIC_TELEGRAM_BOT_USERNAME || 'RaineBankBot';
        window.open(`https://t.me/${botUsername}?start=${data.token}`, '_blank');
        toast.success('Connection link opened in Telegram!');
      } else {
        toast.error(data.error || 'Failed to generate connection link');
      }
    } catch (e) {
      toast.error('Failed to generate connection link');
    }
  };

  const handleTelegramDisconnect = async () => {
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'disconnect_telegram' })
      });
      if (res.ok) {
        setSettings(prev => ({ ...prev, telegram_chat_id: '' }));
        toast.success('Telegram disconnected');
      }
    } catch (e) {
      toast.error('Failed to disconnect');
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings)
      });
      const data = await res.json();
      if (data.success) {
        toast.success('Settings saved successfully!');
      } else {
        toast.error(data.error || 'Failed to save settings');
      }
    } catch (err) {
      toast.error('An error occurred while saving.');
    }
    setSaving(false);
  };

  const handlePasswordChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (newPassword !== confirmPassword) {
      toast.error('New passwords do not match.');
      return;
    }
    if (newPassword.length < 8) {
      toast.error('Password must be at least 8 characters.');
      return;
    }
    if (TURNSTILE_SITE_KEY && !turnstileToken) {
      toast.error('Please complete the bot check.');
      return;
    }
    setIsChangingPassword(true);
    try {
      // Re-authenticate with current password first
      const { data: { user } } = await supabase.auth.getUser();
      if (!user?.email) throw new Error('Not authenticated');

      const { error: signInError } = await supabase.auth.signInWithPassword({
        email: user.email,
        password: currentPassword,
        // Checking the current password is a sign-in, which Supabase's CAPTCHA covers.
        options: { captchaToken: turnstileToken || undefined },
      });
      if (signInError) {
        toast.error('Current password is incorrect.');
        return;
      }

      const { error } = await supabase.auth.updateUser({ password: newPassword });
      if (error) throw error;

      toast.success('Password updated successfully!');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err: any) {
      toast.error(err.message || 'Failed to update password.');
    } finally {
      setTurnstileToken('');
      resetTurnstile();
      setIsChangingPassword(false);
    }
  };

  if (loading) {
    return <div className="page-content" style={{ display: 'flex', justifyContent: 'center', alignItems: 'center' }}>Loading settings...</div>;
  }

  return (
    <div className="page-content">
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '32px' }}>
        <div>
          <h1 style={{ fontSize: '28px', fontWeight: 700, margin: '0 0 8px 0', background: 'linear-gradient(to right, var(--text-primary), var(--text-secondary))', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent' }}>Vault Settings</h1>
          <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: '15px' }}>Configure your personalized risk appetite and execution preferences.</p>
        </div>
        <button
          onClick={handleSave}
          disabled={saving}
          style={{
            display: 'flex', alignItems: 'center', gap: '8px',
            background: 'var(--accent)', color: '#fff', border: 'none',
            padding: '12px 24px', borderRadius: '8px', cursor: 'pointer',
            fontWeight: 600, transition: 'all 0.2s', opacity: saving ? 0.7 : 1
          }}
        >
          <Save size={18} />
          {saving ? 'Saving...' : 'Save Settings'}
        </button>
      </div>

      {subscription && (
        <div style={{ background: 'var(--input-bg)', padding: '24px', borderRadius: '12px', border: '1px solid var(--border-color)', marginBottom: '32px' }}>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '18px', margin: '0 0 16px 0' }}>
            <Activity size={20} color="var(--accent)" />
            Billing & Subscription
          </h2>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '16px' }}>
            <div>
              <p style={{ margin: '0 0 8px 0', fontSize: '16px', fontWeight: 600 }}>{subscription.plan_tier === 'pro' ? `${PRO_PLAN_NAME} ($${subscription.billing_amount_usd}/mo)` : 'Free Tier'}</p>
              <p style={{ margin: 0, fontSize: '14px', color: 'var(--text-secondary)' }}>
                {subscription.status === 'active' ? (
                  subscription.cancel_at_period_end
                    ? `Cancels on ${new Date(subscription.next_billing_date).toLocaleDateString()}`
                    : `Next billing date: ${new Date(subscription.next_billing_date).toLocaleDateString()}`
                ) : (
                  `Status: ${subscription.status}`
                )}
              </p>
            </div>
            {subscription.status === 'active' && (
              <button
                onClick={toggleCancellation}
                style={{
                  padding: '10px 20px',
                  borderRadius: '8px',
                  background: subscription.cancel_at_period_end ? 'var(--accent)' : 'transparent',
                  color: subscription.cancel_at_period_end ? '#fff' : '#ef4444',
                  border: `1px solid ${subscription.cancel_at_period_end ? 'var(--accent)' : '#ef4444'}`,
                  cursor: 'pointer',
                  fontWeight: 600,
                  transition: 'all 0.2s'
                }}
              >
                {subscription.cancel_at_period_end ? 'Resume Subscription' : 'Cancel Subscription'}
              </button>
            )}
          </div>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '32px' }}>

        {/* Risk Panel */}
        <div style={{ background: 'var(--input-bg)', padding: '24px', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
          <h2 style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '18px', margin: '0 0 24px 0' }}>
            <ShieldAlert size={20} color="var(--accent)" />
            Risk Profiling
          </h2>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                Trading Capital (USD)
                <HintTooltip text="This is the money in your USD wallet. It goes up when you deposit or a trade wins, and down when you withdraw or a trade loses. The AI uses it to decide how big your trades should be." />
              </label>
              <input type="text" aria-label="Trading Capital (USD)" value={Number(settings.portfolio_capital).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} readOnly style={{ cursor: 'default', opacity: 0.7, width: '100%', padding: '12px', borderRadius: '8px', background: 'transparent', border: '1px solid var(--border-color)', color: 'var(--text-primary)' }} />
            </div>
            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                Risk Per Trade (%) - {Number(settings.risk_per_trade_pct) * 100}%
                <HintTooltip text="The maximum slice of your bankroll you are willing to lose on a single bad trade. If this is 1% and you have $10,000, the AI ensures you only lose exactly $100 if a stop-loss is hit." />
              </label>
              <input type="number" step="0.001" name="risk_per_trade_pct" value={settings.risk_per_trade_pct} onChange={handleChange} style={{ width: '100%', padding: '12px', borderRadius: '8px', background: 'transparent', border: '1px solid var(--border-color)', color: 'var(--text-primary)' }} />
            </div>
            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                Global Portfolio Heat Cap (%) - {Number(settings.max_portfolio_heat_pct) * 100}%
                <HintTooltip text="Your 'total exposure limit'. If set to 10%, across all open trades combined you will never risk more than 10% of your account at the same time. If hit, the system prevents opening new trades until some close." />
              </label>
              <input type="number" step="0.01" name="max_portfolio_heat_pct" value={settings.max_portfolio_heat_pct} onChange={handleChange} style={{ width: '100%', padding: '12px', borderRadius: '8px', background: 'transparent', border: '1px solid var(--border-color)', color: 'var(--text-primary)' }} />
            </div>
            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                Max Drawdown Protection (%) - {Number(settings.max_drawdown_pct) * 100}%
                <HintTooltip text="The absolute maximum drop your account can take from its highest peak. If the AI loses this much, the Drawdown Breaker physically disconnects the broker to protect your capital. Perfect for passing strict Prop Firm rules." />
              </label>
              <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
                <input type="number" step="0.01" name="max_drawdown_pct" value={settings.max_drawdown_pct} onChange={handleChange} style={{ flex: 1, padding: '12px', borderRadius: '8px', background: 'transparent', border: '1px solid var(--border-color)', color: 'var(--text-primary)' }} />
                <button
                  onClick={() => setShowBreakerModal(true)}
                  style={{ padding: '12px 16px', background: 'var(--panel-bg)', border: '1px solid var(--border-color)', borderRadius: '8px', color: 'var(--text-primary)', cursor: 'pointer', fontSize: '14px', fontWeight: 600 }}>
                  Reset Breaker
                </button>
              </div>
            </div>
            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                Max Spread Tolerance (Points)
                <HintTooltip text="A safety filter to prevent paying exorbitant broker fees. If a crazy news event inflates the broker's spread beyond this point tolerance, the AI refuses to execute the trade so you don't get ripped off." />
              </label>
              <input type="number" step="1" name="max_spread_points" value={settings.max_spread_points} onChange={handleChange} style={{ width: '100%', padding: '12px', borderRadius: '8px', background: 'transparent', border: '1px solid var(--border-color)', color: 'var(--text-primary)' }} />
            </div>
            <div>
              <label style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '8px' }}>
                Max Volume Per Trade (Lots)
                <HintTooltip text="A hard speed-limit on the physical size of a trade. Even if your Risk Per Trade says you can afford to buy 175 lots, if this is set to 50, the AI will shrink the order down to 50 lots so the broker doesn't reject it." />
              </label>
              <input type="number" min="0.01" step="0.01" name="max_volume_per_trade" value={settings.max_volume_per_trade} onChange={handleChange} style={{ width: '100%', padding: '12px', borderRadius: '8px', background: 'transparent', border: '1px solid var(--border-color)', color: 'var(--text-primary)' }} />
            </div>
          </div>
        </div>

        {/* Execution & UI Panel */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '32px' }}>

          {/* Preferences */}
          <div style={{ background: 'var(--input-bg)', padding: '24px', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
            <h2 style={{ fontSize: '18px', margin: '0 0 24px 0' }}>UI Preferences</h2>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div>
                <p style={{ margin: '0 0 4px 0', fontWeight: 500 }}>Theme Mode</p>
                <p style={{ margin: 0, fontSize: '13px', color: 'var(--text-secondary)' }}>Toggle between Light and Dark interface.</p>
              </div>
              <button
                onClick={toggleTheme}
                style={{
                  display: 'flex', alignItems: 'center', gap: '8px',
                  background: 'transparent', border: '1px solid var(--border-color)',
                  color: 'var(--text-primary)', padding: '8px 16px', borderRadius: '8px', cursor: 'pointer'
                }}
              >
                {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
                {theme === 'dark' ? 'Light Mode' : 'Dark Mode'}
              </button>
            </div>
          </div>

          {/* Alerts & Notifications */}
          <div style={{ background: 'var(--input-bg)', padding: '24px', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
            <h2 style={{ fontSize: '18px', fontWeight: '600', marginBottom: '16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Activity size={20} color="var(--text-secondary)" />
              Telegram Alerts
            </h2>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '16px', background: 'rgba(255,255,255,0.02)', borderRadius: '8px', border: '1px solid var(--border-color)' }}>
              <div>
                <p style={{ margin: '0 0 4px 0', fontWeight: 500 }}>{settings.telegram_chat_id ? 'Connected' : 'Not Connected'}</p>
                <p style={{ margin: 0, fontSize: '13px', color: 'var(--text-secondary)' }}>
                  {settings.telegram_chat_id
                    ? 'Your account is linked. You will receive AI trade alerts directly to your Telegram app.'
                    : 'Receive instant, automated AI trade signals directly to your phone via Telegram.'}
                </p>
              </div>
              {settings.telegram_chat_id ? (
                <button
                  onClick={handleTelegramDisconnect}
                  style={{ background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444', border: '1px solid rgba(239, 68, 68, 0.2)', padding: '8px 16px', borderRadius: '6px', fontWeight: 500, cursor: 'pointer' }}>
                  Disconnect
                </button>
              ) : (
                <button
                  onClick={handleTelegramConnect}
                  style={{ background: 'var(--accent-primary)', color: '#fff', border: 'none', padding: '8px 16px', borderRadius: '6px', fontWeight: 500, cursor: 'pointer' }}>
                  Connect Telegram
                </button>
              )}
            </div>
          </div>

          {/* Security */}
          <div style={{ background: 'var(--input-bg)', padding: '24px', borderRadius: '12px', border: '1px solid var(--border-color)' }}>
            <h2 style={{ fontSize: '18px', fontWeight: 600, marginBottom: '16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Lock size={20} color="var(--text-secondary)" />
              Security
            </h2>
            <form onSubmit={handlePasswordChange} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '13px', color: 'var(--text-secondary)', marginBottom: '6px', fontWeight: 600 }}>CURRENT PASSWORD</label>
                <input
                  type="password"
                  value={currentPassword}
                  onChange={e => setCurrentPassword(e.target.value)}
                  required
                  placeholder="Enter current password"
                  style={{ width: '100%', padding: '12px', borderRadius: '8px', background: 'transparent', border: '1px solid var(--border-color)', color: 'var(--text-primary)', outline: 'none', boxSizing: 'border-box' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '13px', color: 'var(--text-secondary)', marginBottom: '6px', fontWeight: 600 }}>NEW PASSWORD</label>
                <input
                  type="password"
                  value={newPassword}
                  onChange={e => setNewPassword(e.target.value)}
                  required
                  minLength={8}
                  placeholder="Min. 8 characters"
                  style={{ width: '100%', padding: '12px', borderRadius: '8px', background: 'transparent', border: '1px solid var(--border-color)', color: 'var(--text-primary)', outline: 'none', boxSizing: 'border-box' }}
                />
              </div>
              <div>
                <label style={{ display: 'block', fontSize: '13px', color: 'var(--text-secondary)', marginBottom: '6px', fontWeight: 600 }}>CONFIRM NEW PASSWORD</label>
                <input
                  type="password"
                  value={confirmPassword}
                  onChange={e => setConfirmPassword(e.target.value)}
                  required
                  placeholder="Repeat new password"
                  style={{ width: '100%', padding: '12px', borderRadius: '8px', background: 'transparent', border: '1px solid var(--border-color)', color: 'var(--text-primary)', outline: 'none', boxSizing: 'border-box' }}
                />
              </div>
              <Turnstile onToken={onTurnstileToken} />
              <button
                type="submit"
                disabled={isChangingPassword || (!!TURNSTILE_SITE_KEY && !turnstileToken)}
                style={{
                  marginTop: '4px',
                  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px',
                  width: '100%', padding: '12px',
                  background: isChangingPassword ? 'var(--border-color)' : 'var(--accent)',
                  color: '#fff', border: 'none', borderRadius: '8px',
                  fontWeight: 600, cursor: isChangingPassword ? 'not-allowed' : 'pointer',
                  transition: 'all 0.2s', opacity: isChangingPassword ? 0.7 : 1
                }}
              >
                <KeyRound size={16} />
                {isChangingPassword ? 'Updating...' : 'Update Password'}
              </button>
            </form>
          </div>

        </div>
      </div>

      {/* Reset Breaker Confirmation Modal */}
      {showBreakerModal && typeof document !== 'undefined' ? <>{createPortal(
        <div style={{
          position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
          background: 'rgba(0,0,0,0.7)', backdropFilter: 'blur(4px)',
          display: 'flex', justifyContent: 'center', alignItems: 'center',
          zIndex: 99999
        }}>
          <div style={{
            background: 'var(--bg-color)', border: '1px solid var(--border-color)',
            borderRadius: '16px', padding: '32px', maxWidth: '400px', width: '90%',
            boxShadow: '0 24px 48px rgba(0,0,0,0.5)'
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '16px' }}>
              <ShieldAlert size={28} color="#ef4444" />
              <h3 style={{ margin: 0, fontSize: '20px', fontWeight: 700 }}>Reset Drawdown Breaker?</h3>
            </div>
            <p style={{ color: 'var(--text-secondary)', fontSize: '15px', lineHeight: '1.6', marginBottom: '24px' }}>
              Resetting the Drawdown Breaker will erase your High-Water Mark and immediately resume trading. Are you sure you want to do this?
            </p>
            <div style={{ display: 'flex', gap: '12px', justifyContent: 'flex-end' }}>
              <button
                onClick={() => setShowBreakerModal(false)}
                style={{ padding: '10px 16px', borderRadius: '8px', border: '1px solid var(--border-color)', background: 'transparent', color: 'var(--text-primary)', cursor: 'pointer', fontWeight: 600 }}
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  setSettings(prev => ({ ...prev, high_water_mark_equity: 0 }));
                  toast.success("Breaker Reset! Remember to click Save Settings.");
                  setShowBreakerModal(false);
                }}
                style={{ padding: '10px 16px', borderRadius: '8px', border: 'none', background: '#ef4444', color: '#fff', cursor: 'pointer', fontWeight: 600 }}
              >
                Yes, Reset Breaker
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}</> : null}

    </div>
  );
}