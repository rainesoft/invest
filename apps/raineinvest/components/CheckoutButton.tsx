'use client';

import { useState } from 'react';
import { usePaystackPayment } from 'react-paystack';
import { useRouter } from 'next/navigation';
import { CreditCard, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';

interface CheckoutButtonProps {
  email: string;
  userId: string;
  /** Display only. The amount actually charged is set by /api/checkout/session. */
  amountUSD: number;
}

type CheckoutSession = {
  reference: string;
  amount_minor: number;
  currency: string;
  email: string;
  amount_usd: number;
};

const PAYSTACK_PUBLIC_KEY = process.env.NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY || '';

export default function CheckoutButton({ email }: CheckoutButtonProps) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [coupon, setCoupon] = useState('');

  // Base config; the server-issued session overrides reference/amount/currency
  // at initialisation time.
  const initializePayment = usePaystackPayment({
    publicKey: PAYSTACK_PUBLIC_KEY,
    email,
    amount: 0,
    currency: 'GHS',
    channels: ['card', 'bank', 'ussd', 'qr', 'mobile_money', 'bank_transfer'],
  });

  const redeemCoupon = async (code: string) => {
    try {
      const res = await fetch('/api/coupon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ couponCode: code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Invalid coupon');
        setLoading(false);
        return;
      }
      toast.success(data.message || 'Coupon applied!');
      setTimeout(() => {
        router.refresh();
        setLoading(false);
      }, 1500);
    } catch {
      toast.error('Failed to verify coupon');
      setLoading(false);
    }
  };

  const handleCheckout = async () => {
    setLoading(true);

    const code = coupon.trim();
    if (code) {
      await redeemCoupon(code);
      return;
    }

    if (!PAYSTACK_PUBLIC_KEY) {
      toast.error('Payments are not configured. Please contact support.');
      setLoading(false);
      return;
    }

    let session: CheckoutSession;
    try {
      const res = await fetch('/api/checkout/session', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error || 'Could not start checkout');
        setLoading(false);
        return;
      }
      session = data as CheckoutSession;
    } catch {
      toast.error('Could not start checkout');
      setLoading(false);
      return;
    }

    initializePayment({
      config: {
        email: session.email,
        reference: session.reference,
        amount: session.amount_minor,
        currency: session.currency,
        channels: ['card', 'bank', 'ussd', 'qr', 'mobile_money', 'bank_transfer'],
      },
      onSuccess: () => {
        // The webhook performs the upgrade; give it a moment, then refresh.
        setTimeout(() => {
          router.refresh();
          setLoading(false);
        }, 2000);
      },
      onClose: () => setLoading(false),
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', width: '100%' }}>
      <input
        type="text"
        placeholder="Coupon Code (Optional)"
        value={coupon}
        onChange={(e) => setCoupon(e.target.value)}
        maxLength={64}
        style={{
          width: '100%',
          padding: '0.75rem',
          backgroundColor: 'var(--bg-secondary)',
          border: '1px solid var(--border-color)',
          borderRadius: '8px',
          color: 'var(--text-primary)',
          fontSize: '0.9rem',
          outline: 'none',
        }}
      />
      <button
        onClick={handleCheckout}
        disabled={loading}
        style={{
          width: '100%',
          padding: '0.875rem',
          backgroundColor: '#10b981',
          color: '#000',
          border: 'none',
          borderRadius: '8px',
          fontSize: '1rem',
          fontWeight: 600,
          cursor: loading ? 'not-allowed' : 'pointer',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '0.5rem',
          transition: 'background-color 0.2s',
          opacity: loading ? 0.7 : 1,
        }}
        onMouseOver={(e) => {
          if (!loading) e.currentTarget.style.backgroundColor = '#0ea5e9';
        }}
        onMouseOut={(e) => {
          if (!loading) e.currentTarget.style.backgroundColor = '#10b981';
        }}
      >
        {loading ? (
          <>
            <Loader2 className="animate-spin" size={20} />
            Processing Upgrade...
          </>
        ) : (
          <>
            <CreditCard size={18} />
            Upgrade to Alpha
          </>
        )}
      </button>
    </div>
  );
}
