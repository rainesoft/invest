'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { CreditCard, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';

interface CheckoutButtonProps {
  email: string;
  userId: string;
  amountUSD: number; // The base software fee in USD
}

export default function CheckoutButton({
  email,
  userId,
  amountUSD,
}: CheckoutButtonProps) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [exchangeRate, setExchangeRate] = useState<number | null>(null);
  const [coupon, setCoupon] = useState('');

  // Fetch the live USD -> GHS exchange rate on mount
  useEffect(() => {
    async function fetchRate() {
      try {
        const res = await fetch('https://api.exchangerate-api.com/v4/latest/USD');
        const data = await res.json();
        if (data && data.rates && data.rates.GHS) {
          setExchangeRate(data.rates.GHS);
        } else {
          setExchangeRate(15.0); // Fallback rate if API fails
        }
      } catch (err) {
        console.error("Failed to fetch exchange rate", err);
        setExchangeRate(15.0); // Fallback rate
      }
    }
    fetchRate();
  }, []);

  // Calculate dynamic amount in pesewas (lowest denomination)
  const dynamicAmountPesewas = exchangeRate ? Math.round(amountUSD * exchangeRate * 100) : 0;

  const config = {
    // SUB- marks a subscription payment for the Paystack webhook (DEP- is a deposit).
    reference: `SUB-${userId.slice(0, 8)}-${Date.now()}`,
    email,
    amount: dynamicAmountPesewas, 
    currency: 'GHS',
    publicKey: process.env.NEXT_PUBLIC_PAYSTACK_PUBLIC_KEY || '',
    channels: ['card', 'bank', 'ussd', 'qr', 'mobile_money', 'bank_transfer'],
    metadata: {
      custom_fields: [
        {
          display_name: 'User ID',
          variable_name: 'user_id',
          value: userId,
        },
        {
          display_name: 'Billing Amount USD',
          variable_name: 'billing_amount_usd',
          value: amountUSD,
        }
      ],
    },
  };

  const handleCheckout = async () => {
    if (!exchangeRate) return; // Prevent checkout until rate loads
    setLoading(true);

    // Any entered code is checked by the server; the real code is never shipped to the browser.
    if (coupon.trim()) {
      try {
        const res = await fetch('/api/coupon', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ couponCode: coupon.trim() })
        });
        const data = await res.json();
        if (res.ok) {
          toast.success("Coupon Applied! 3 Months Free.");
          setTimeout(() => {
            router.refresh();
            setLoading(false);
          }, 1500);
          return;
        } else {
          toast.error(data.error || "Invalid Coupon");
          setLoading(false);
          return;
        }
      } catch (err) {
        toast.error("Failed to verify coupon");
        setLoading(false);
        return;
      }
    }

    if (!config.publicKey) {
      alert("Missing Paystack Public Key! Did you restart the server?");
      setLoading(false);
      return;
    }
    try {
      // Paystack's official inline checkout. Loaded on click because it
      // touches window and must never run during server rendering.
      const { default: PaystackPop } = await import('@paystack/inline-js');
      new PaystackPop().newTransaction({
        key: config.publicKey,
        email: config.email,
        amount: config.amount,
        currency: config.currency,
        reference: config.reference,
        channels: config.channels,
        metadata: config.metadata,
        onSuccess,
        onCancel: onClose,
      });
    } catch (err) {
      console.error('Could not open Paystack checkout', err);
      toast.error('Could not open the payment window. Please try again.');
      setLoading(false);
    }
  };

  const onSuccess = (reference: any) => {
    setLoading(true);
    // We refresh the router to aggressively invalidate cache and re-fetch the subscription tier
    setTimeout(() => {
      router.refresh();
      setLoading(false);
    }, 2000); // Wait a moment for webhook to process
  };

  const onClose = () => {
    setLoading(false);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem', width: '100%' }}>
      <input 
        type="text" 
        placeholder="Coupon Code (Optional)" 
        value={coupon}
        onChange={(e) => setCoupon(e.target.value)}
        style={{
          width: '100%',
          padding: '0.75rem',
          backgroundColor: 'var(--bg-secondary)',
          border: '1px solid var(--border-color)',
          borderRadius: '8px',
          color: 'var(--text-primary)',
          fontSize: '0.9rem',
          outline: 'none'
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
            Upgrade to Pro Signals
          </>
        )}
      </button>
    </div>
  );
}
