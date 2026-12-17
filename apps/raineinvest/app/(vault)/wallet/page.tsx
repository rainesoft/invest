'use client';

import { useState, useEffect } from 'react';
import { supabase } from '@lib/supabase';
import { Wallet, ArrowDownToLine, ArrowUpFromLine, RefreshCcw, Landmark, Info } from 'lucide-react';
import toast from 'react-hot-toast';

const InfoTooltip = ({ text }: { text: string }) => {
  const [show, setShow] = useState(false);
  return (
    <div
      style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', cursor: 'help', marginLeft: 'auto' }}
      onMouseEnter={() => setShow(true)}
      onMouseLeave={() => setShow(false)}
    >
      <Info size={16} color="#9ca3af" />
      {show && (
        <div style={{
          position: 'absolute',
          bottom: '100%',
          right: 0,
          marginBottom: '8px',
          padding: '10px 14px',
          background: '#1f2937',
          color: '#f9fafb',
          fontSize: '13px',
          borderRadius: '8px',
          width: '240px',
          pointerEvents: 'none',
          zIndex: 9999,
          textAlign: 'left',
          boxShadow: '0 8px 24px rgba(0,0,0,0.6)',
          border: '1px solid rgba(255,255,255,0.1)',
          lineHeight: '1.5'
        }}>
          {text}
        </div>
      )}
    </div>
  );
};

export default function WalletPage() {
  const [wallets, setWallets] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('USD');
  const [isDepositing, setIsDepositing] = useState(false);

  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [withdrawWalletId, setWithdrawWalletId] = useState('');
  const [payout, setPayout] = useState({ method: 'bank', provider: '', account_name: '', account_number: '' });
  const [isWithdrawing, setIsWithdrawing] = useState(false);
  const [debugInfo, setDebugInfo] = useState<string[]>([]);

  useEffect(() => {
    fetchWallets();
  }, []);

  const fetchWallets = async () => {
    const logs: string[] = [];
    setLoading(true);
    try {
      const { data: { session }, error: sessionError } = await supabase.auth.getSession();
      logs.push(`Session: ${session ? `✅ user=${session.user.id.slice(0, 8)}...` : `❌ null (sessionError=${JSON.stringify(sessionError)})`}`);
      if (!session) {
        setDebugInfo(logs);
        setLoading(false);
        return;
      }

      const { data, error } = await supabase
        .from('wallets')
        .select('*')
        .eq('user_id', session.user.id)
        .eq('is_platform', false)
        .order('currency', { ascending: true });

      logs.push(`Wallets query: rows=${data?.length ?? 'null'}, error=${error ? JSON.stringify(error) : 'none'}`);
      setDebugInfo([...logs]);

      if (error) {
        toast.error('Could not load wallets.');
        return;
      }

      if (!data || data.length === 0) {
        setWallets([]);
        return;
      }

      setWallets(data.map((w: any) => ({ ...w, locked_balance: 0, unlocked_balance: Number(w.balance) })));
      if (data.length > 0) setWithdrawWalletId(prev => prev || data[0].id);

      try {
        const thirtyDaysAgo = new Date();
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
        const { data: deposits } = await supabase
          .from('deposit_requests')
          .select('wallet_id, amount')
          .eq('user_id', session.user.id)
          .in('status', ['DEPOSITED', 'CLEARED'])
          .gte('created_at', thirtyDaysAgo.toISOString());
        if (deposits && deposits.length > 0) {
          setWallets(data.map((w: any) => {
            const lockedSum = deposits.filter((d: any) => d.wallet_id === w.id).reduce((sum: number, d: any) => sum + Number(d.amount), 0);
            return { ...w, locked_balance: Math.min(Number(w.balance), lockedSum), unlocked_balance: Math.max(0, Number(w.balance) - lockedSum) };
          }));
        }
      } catch (enrichErr) {
        logs.push(`Lock enrichment: ⚠️ ${enrichErr}`);
        setDebugInfo([...logs]);
      }
    } catch (err) {
      logs.push(`Unexpected error: ❌ ${err}`);
      setDebugInfo([...logs]);
      toast.error('An unexpected error occurred.');
    } finally {
      setLoading(false);
    }
  };

  const handleDeposit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsDepositing(true);

    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('Not authenticated');

      const res = await fetch('/api/wallet/deposit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`
        },
        body: JSON.stringify({ amount: parseFloat(amount), currency })
      });

      const data = await res.json();

      if (data.authorization_url) {
        if (data.charge_currency && data.charge_amount) {
          toast.success(`Redirecting to Paystack to pay ${data.charge_currency} ${Number(data.charge_amount).toFixed(2)}`);
        }
        window.location.href = data.authorization_url;
      } else {
        toast.error(data.error || 'Failed to initialize deposit');
      }
    } catch (err) {
      toast.error('An error occurred');
    } finally {
      setIsDepositing(false);
    }
  };

  const handleWithdraw = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!withdrawWalletId) return toast.error('Please select a wallet');

    setIsWithdrawing(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error('Not authenticated');

      const selectedWallet = wallets.find(w => w.id === withdrawWalletId);
      if (!selectedWallet) throw new Error('Invalid wallet');

      if (parseFloat(withdrawAmount) > (selectedWallet.unlocked_balance ?? selectedWallet.balance)) {
        throw new Error(`Insufficient unlocked funds. You have $${selectedWallet.locked_balance || 0} locked.`);
      }

      const res = await fetch('/api/wallet/withdraw', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`
        },
        body: JSON.stringify({
          amount: parseFloat(withdrawAmount),
          currency: selectedWallet.currency,
          walletId: withdrawWalletId,
          destination: payout
        })
      });

      const data = await res.json();

      if (!res.ok) {
        throw new Error(data.error || 'Failed to request withdrawal');
      }

      if (data.scheduled_for) {
        const dateStr = new Date(data.scheduled_for).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        toast.success(`Withdrawal scheduled successfully for ${dateStr}!`);
      } else {
        toast.success(data.message || 'Withdrawal initiated successfully!');
      }
      setWithdrawAmount('');
      fetchWallets(); // refresh balances
    } catch (err: any) {
      toast.error(err.message || 'An error occurred');
    } finally {
      setIsWithdrawing(false);
    }
  };

  if (loading) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '50vh' }}>
        <div style={{ color: '#38bdf8', fontSize: '18px', fontWeight: 600 }}>Syncing Ledger...</div>
      </div>
    );
  }

  return (
    <div style={{ paddingBottom: '64px' }}>
      {/* Header section */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '40px', flexWrap: 'wrap', gap: '16px' }}>
        <div>
          <h1 style={{ fontSize: '36px', fontWeight: 800, color: '#fff', letterSpacing: '-1px', margin: 0, display: 'flex', alignItems: 'center', gap: '12px' }}>
            Wallet
          </h1>
          <p style={{ color: '#9ca3af', fontSize: '15px', marginTop: '8px' }}>
            Manage your institutional trading capital across multiple currencies.
          </p>
        </div>
        <button
          onClick={fetchWallets}
          style={{
            background: 'rgba(255,255,255,0.05)',
            border: '1px solid rgba(255,255,255,0.1)',
            padding: '10px',
            borderRadius: '12px',
            color: '#e5e7eb',
            cursor: 'pointer',
            transition: 'all 0.2s'
          }}
        >
          <RefreshCcw size={20} />
        </button>
      </div>



      {/* Balances Grid */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '24px', marginBottom: '40px' }}>
        {wallets.length === 0 ? (
          <div style={{ gridColumn: '1 / -1', background: '#111', border: '1px solid rgba(255,255,255,0.05)', padding: '48px 32px', borderRadius: '24px', textAlign: 'center' }}>
            <div style={{ color: '#9ca3af', fontSize: '16px' }}>No active wallets found. Make a deposit to instantiate your ledger.</div>
          </div>
        ) : (
          wallets.map(w => (
            <div key={w.id} style={{
              background: 'linear-gradient(145deg, rgba(30,30,30,0.8) 0%, rgba(15,15,15,0.8) 100%)',
              border: '1px solid rgba(255,255,255,0.05)',
              padding: '32px',
              borderRadius: '24px',
              position: 'relative',
              overflow: 'hidden'
            }}>
              <div style={{ position: 'absolute', top: '-10px', right: '-10px', opacity: 0.05, transform: 'rotate(15deg)' }}>
                <Wallet size={120} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '16px' }}>
                  <div>
                    <div style={{ fontSize: '12px', color: '#9ca3af', marginBottom: '4px', fontWeight: 600, textTransform: 'uppercase' }}>Ledger Balance</div>
                    <div style={{ fontSize: '32px', fontWeight: 800, color: '#fff', letterSpacing: '-1px', lineHeight: 1 }}>
                      {w.currency === 'USD' ? '$' : w.currency === 'NGN' ? '₦' : '₵'}{Number(w.balance).toLocaleString(undefined, { minimumFractionDigits: 2 })}
                    </div>
                    <div style={{ fontSize: '12px', color: '#38bdf8', marginTop: '6px', fontWeight: 500 }}>Total institutional capital</div>
                  </div>
                  <div>
                    <div style={{ fontSize: '12px', color: '#9ca3af', marginBottom: '4px', fontWeight: 600, textTransform: 'uppercase' }}>Available Balance</div>
                    <div style={{ fontSize: '32px', fontWeight: 800, color: '#4ade80', letterSpacing: '-1px', lineHeight: 1 }}>
                      {w.currency === 'USD' ? '$' : w.currency === 'NGN' ? '₦' : '₵'}{Number(w.unlocked_balance !== undefined ? w.unlocked_balance : w.balance).toLocaleString(undefined, { minimumFractionDigits: 2 })}
                    </div>
                    <div style={{ fontSize: '12px', color: '#9ca3af', marginTop: '6px', fontWeight: 500 }}>Cleared for withdrawal</div>
                  </div>
                </div>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Actions Grid */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '24px' }}>
        {/* Deposit Card */}
        <div style={{ background: '#111', border: '1px solid rgba(255,255,255,0.05)', padding: '32px', borderRadius: '24px' }}>
          <h3 style={{ fontSize: '20px', fontWeight: 700, color: '#fff', marginBottom: '24px', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <ArrowDownToLine size={20} color="#4ade80" />
            Deposit Capital
            <InfoTooltip text="Deposits take 3–5 business days to clear as funds are routed through our master broker account. All new deposits are subject to a 30-day lockup before they can be withdrawn." />
          </h3>
          <form onSubmit={handleDeposit} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '13px', color: '#9ca3af', marginBottom: '8px', fontWeight: 600 }}>CURRENCY</label>
              <select
                value={currency}
                onChange={e => setCurrency(e.target.value)}
                style={{ width: '100%', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px', padding: '12px 16px', color: '#fff', fontSize: '15px', outline: 'none' }}
              >
                <option value="USD">USD - US Dollar</option>
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '13px', color: '#9ca3af', marginBottom: '8px', fontWeight: 600 }}>AMOUNT</label>
              <input
                type="number"
                min="1"
                step="0.01"
                required
                value={amount}
                onChange={e => setAmount(e.target.value)}
                placeholder="0.00"
                style={{ width: '100%', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px', padding: '12px 16px', color: '#fff', fontSize: '15px', outline: 'none' }}
              />
              <p style={{ fontSize: '12px', color: '#9ca3af', marginTop: '8px', lineHeight: 1.5 }}>
                Paystack charges you in Ghana cedis (GHS) at today&apos;s exchange rate. Your wallet is credited the amount above in US dollars.
              </p>
            </div>
            <button
              type="submit"
              disabled={isDepositing}
              style={{
                marginTop: '8px',
                width: '100%',
                background: isDepositing ? '#374151' : '#4ade80',
                color: isDepositing ? '#9ca3af' : '#064e3b',
                fontWeight: 700,
                padding: '14px',
                borderRadius: '12px',
                border: 'none',
                cursor: isDepositing ? 'not-allowed' : 'pointer',
                transition: 'all 0.2s'
              }}
            >
              {isDepositing ? 'Initializing...' : 'Proceed to Gateway'}
            </button>
          </form>
        </div>

        {/* Withdraw Card */}
        <div style={{ background: '#111', border: '1px solid rgba(255,255,255,0.05)', padding: '32px', borderRadius: '24px' }}>
          <h3 style={{ fontSize: '20px', fontWeight: 700, color: '#fff', marginBottom: '24px', display: 'flex', alignItems: 'center', gap: '8px' }}>
            <ArrowUpFromLine size={20} color="#f87171" />
            Request Withdrawal
            <InfoTooltip text="We send withdrawals on the 1st and 15th of every month. Only your Unlocked Balance (deposits older than 30 days) can be withdrawn." />
          </h3>
          <form onSubmit={handleWithdraw} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '13px', color: '#9ca3af', marginBottom: '8px', fontWeight: 600 }}>SOURCE WALLET</label>
              <select
                value={withdrawWalletId}
                onChange={e => setWithdrawWalletId(e.target.value)}
                style={{ width: '100%', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px', padding: '12px 16px', color: '#fff', fontSize: '15px', outline: 'none' }}
              >
                {wallets.map(w => (
                  <option key={w.id} value={w.id}>{w.currency} - Balance: {w.currency === 'USD' ? '$' : w.currency === 'NGN' ? '₦' : '₵'}{Number(w.balance).toFixed(2)}</option>
                ))}
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '13px', color: '#9ca3af', marginBottom: '8px', fontWeight: 600 }}>AMOUNT</label>
              <input
                type="number"
                min="1"
                step="0.01"
                max={wallets.find(w => w.id === withdrawWalletId)?.unlocked_balance || 0}
                required
                value={withdrawAmount}
                onChange={e => setWithdrawAmount(e.target.value)}
                placeholder="0.00"
                style={{ width: '100%', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px', padding: '12px 16px', color: '#fff', fontSize: '15px', outline: 'none' }}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '13px', color: '#9ca3af', marginBottom: '8px', fontWeight: 600 }}>PAY ME BY</label>
              <select
                value={payout.method}
                onChange={e => setPayout(prev => ({ ...prev, method: e.target.value }))}
                style={{ width: '100%', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px', padding: '12px 16px', color: '#fff', fontSize: '15px', outline: 'none' }}
              >
                <option value="bank">Bank account</option>
                <option value="mobile_money">Mobile money</option>
              </select>
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '13px', color: '#9ca3af', marginBottom: '8px', fontWeight: 600 }}>{payout.method === 'bank' ? 'BANK NAME' : 'NETWORK'}</label>
              <input
                type="text"
                required
                maxLength={100}
                value={payout.provider}
                onChange={e => setPayout(prev => ({ ...prev, provider: e.target.value }))}
                placeholder={payout.method === 'bank' ? 'e.g. GCB Bank' : 'e.g. MTN'}
                style={{ width: '100%', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px', padding: '12px 16px', color: '#fff', fontSize: '15px', outline: 'none' }}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '13px', color: '#9ca3af', marginBottom: '8px', fontWeight: 600 }}>ACCOUNT NAME</label>
              <input
                type="text"
                required
                maxLength={100}
                value={payout.account_name}
                onChange={e => setPayout(prev => ({ ...prev, account_name: e.target.value }))}
                placeholder="Name on the account"
                style={{ width: '100%', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px', padding: '12px 16px', color: '#fff', fontSize: '15px', outline: 'none' }}
              />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '13px', color: '#9ca3af', marginBottom: '8px', fontWeight: 600 }}>{payout.method === 'bank' ? 'ACCOUNT NUMBER' : 'MOBILE NUMBER'}</label>
              <input
                type="text"
                required
                maxLength={100}
                value={payout.account_number}
                onChange={e => setPayout(prev => ({ ...prev, account_number: e.target.value }))}
                placeholder="Check this carefully"
                style={{ width: '100%', background: 'rgba(255,255,255,0.05)', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '12px', padding: '12px 16px', color: '#fff', fontSize: '15px', outline: 'none' }}
              />
            </div>
            <button
              type="submit"
              disabled={isWithdrawing || wallets.length === 0}
              style={{
                marginTop: '8px',
                width: '100%',
                background: isWithdrawing ? '#374151' : '#ef4444',
                color: isWithdrawing ? '#9ca3af' : '#fff',
                fontWeight: 700,
                padding: '14px',
                borderRadius: '12px',
                border: 'none',
                cursor: isWithdrawing || wallets.length === 0 ? 'not-allowed' : 'pointer',
                transition: 'all 0.2s'
              }}
            >
              {isWithdrawing ? 'Processing Escrow...' : 'Submit Request'}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
