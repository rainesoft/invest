'use client';

import { useState, useEffect } from 'react';
import { ArrowUpRight, Clock, Loader2 } from 'lucide-react';
import toast from 'react-hot-toast';

type Withdrawal = {
  id: string;
  user_email: string;
  amount: number;
  performance_fee: number;
  currency: string;
  reference_code: string;
  scheduled_for: string | null;
  destination_details: {
    method?: string;
    provider?: string;
    account_name?: string;
    account_number?: string;
    recipient_code?: string;
  } | null;
};

const money = (currency: string, value: number) =>
  `${currency} ${Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default function AdminWithdrawalsPage() {
  const [withdrawals, setWithdrawals] = useState<Withdrawal[]>([]);
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState<string | null>(null);

  useEffect(() => {
    fetchWithdrawals();
  }, []);

  const fetchWithdrawals = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/admin/withdrawals');
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to fetch withdrawals');
      setWithdrawals(data.withdrawals);
    } catch (err: any) {
      toast.error(err.message || 'Failed to fetch withdrawals');
    } finally {
      setLoading(false);
    }
  };

  const closeWithdrawal = async (w: Withdrawal, body: Record<string, string>, done: string) => {
    setSavingId(w.id);
    try {
      const res = await fetch(`/api/admin/withdrawals/${w.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to update the withdrawal');
      toast.success(done);
    } catch (err: any) {
      toast.error(err.message || 'An error occurred');
    } finally {
      setSavingId(null);
      fetchWithdrawals();
    }
  };

  const handlePaid = (w: Withdrawal) => {
    const payoutReference = prompt(
      `Only continue if you have already sent ${money(w.currency, w.amount)} to ${w.user_email}.\n\nEnter the payment reference from your bank or Paystack:`
    )?.trim();
    if (payoutReference) closeWithdrawal(w, { action: 'paid', payoutReference }, 'Marked as paid');
  };

  const handleCancel = (w: Withdrawal) => {
    const refund = Number(w.amount) + Number(w.performance_fee || 0);
    const reason = prompt(
      `Only continue if you have NOT sent the money.\n\nThis returns ${money(w.currency, refund)} to ${w.user_email}'s wallet. Enter the reason:`
    )?.trim();
    if (reason) closeWithdrawal(w, { action: 'cancel', reason }, 'Cancelled and refunded');
  };

  const total = withdrawals.reduce((sum, w) => sum + Number(w.amount), 0);

  return (
    <div className="flex flex-col gap-6 animate-in fade-in duration-500">
      <div className="bg-white/5 border border-white/10 rounded-2xl p-6 flex items-center gap-4 backdrop-blur-xl shadow-2xl">
        <div className="p-3 bg-red-500/10 rounded-xl border border-red-500/20 shadow-[0_0_15px_rgba(239,68,68,0.2)]">
          <ArrowUpRight size={24} className="text-red-400" />
        </div>
        <div>
          <h2 className="text-xl font-bold bg-clip-text text-transparent bg-gradient-to-r from-white to-gray-400 tracking-tight m-0 mb-1">Withdrawals to Pay</h2>
          <p className="text-gray-400 text-sm font-medium m-0">
            {withdrawals.length} request{withdrawals.length !== 1 ? 's' : ''} • Total to send: <span className="text-white font-bold">${total.toLocaleString('en-US', { minimumFractionDigits: 2 })}</span>
          </p>
          <p className="text-gray-400 text-sm m-0 mt-1">Send the money yourself, then mark the request as paid. This page does not send any money.</p>
        </div>
      </div>

      <div className="bg-white/5 border border-white/10 rounded-2xl shadow-2xl overflow-hidden backdrop-blur-xl">
        {loading ? (
          <div className="flex justify-center py-16">
            <Loader2 className="animate-spin text-red-500" size={32} />
          </div>
        ) : withdrawals.length === 0 ? (
          <div className="text-center py-16 px-6 bg-black/20">
            <Clock size={32} className="mx-auto mb-4 text-gray-600" />
            <p className="text-gray-500 font-medium m-0">No withdrawals to pay.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-white/10 text-xs text-gray-400 bg-black/40">
                  <th className="p-5 font-bold uppercase tracking-wider">Customer</th>
                  <th className="p-5 font-bold uppercase tracking-wider">Send</th>
                  <th className="p-5 font-bold uppercase tracking-wider">Pay To</th>
                  <th className="p-5 font-bold uppercase tracking-wider">Due</th>
                  <th className="p-5 font-bold uppercase tracking-wider text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {withdrawals.map((w) => {
                  const to = w.destination_details;
                  const isDue = !w.scheduled_for || new Date(w.scheduled_for) <= new Date();
                  return (
                    <tr key={w.id} className="hover:bg-white/5 transition-colors">
                      <td className="p-5 text-white text-sm font-medium">
                        {w.user_email}
                        <div className="text-gray-500 text-xs font-mono mt-1">{w.reference_code}</div>
                      </td>
                      <td className="p-5 text-white text-base font-bold whitespace-nowrap">
                        {money(w.currency, w.amount)}
                        <div className="text-gray-500 text-xs font-medium mt-1">Fee kept: {money(w.currency, w.performance_fee)}</div>
                      </td>
                      <td className="p-5 text-gray-300 text-sm">
                        {to?.account_number ? (
                          <>
                            <div className="text-white font-mono">{to.account_number}</div>
                            <div>{to.account_name}</div>
                            <div className="text-gray-500 text-xs">{to.provider} ({to.method === 'mobile_money' ? 'mobile money' : 'bank'})</div>
                          </>
                        ) : (to?.recipient_code || 'No details given')}
                      </td>
                      <td className={`p-5 text-sm font-medium whitespace-nowrap ${isDue ? 'text-red-400' : 'text-gray-400'}`}>
                        {w.scheduled_for ? new Date(w.scheduled_for).toLocaleDateString() : 'Now'}
                      </td>
                      <td className="p-5 text-right whitespace-nowrap">
                        <button
                          onClick={() => handlePaid(w)}
                          disabled={savingId !== null}
                          className="px-4 py-2 rounded-lg font-bold text-sm bg-emerald-600 text-white hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {savingId === w.id ? 'Saving...' : 'Mark as paid'}
                        </button>
                        <button
                          onClick={() => handleCancel(w)}
                          disabled={savingId !== null}
                          className="ml-2 px-4 py-2 rounded-lg font-bold text-sm border border-white/10 text-gray-300 hover:bg-white/10 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          Cancel
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
