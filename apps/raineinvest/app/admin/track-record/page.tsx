import { redirect } from 'next/navigation';
import { createClient } from '@supabase/supabase-js';
import { isAdminSession } from '@lib/require-admin';
import { formatR, MIN_SCORED_FOR_JUDGEMENT, summarizeTrackRecord } from '@core/track-record';

export const revalidate = 0;

// Admin-only view of the full track record. The landing page hides these numbers until
// MIN_SCORED_FOR_JUDGEMENT signals are scored; this page always shows them, including
// shadow (unpublished) segments.

const cell = 'px-3 py-2 text-sm whitespace-nowrap';
const head = `${cell} text-left text-xs uppercase tracking-wide text-gray-500 font-semibold`;

function rClass(r: number | null | undefined) {
  if (r === null || r === undefined || !Number.isFinite(Number(r))) return 'text-gray-400';
  return Number(r) > 0 ? 'text-green-400' : Number(r) < 0 ? 'text-red-400' : 'text-gray-300';
}

function fmtR(r: unknown) {
  const n = r === null || r === undefined ? NaN : Number(r);
  return Number.isFinite(n) ? formatR(n) : '–';
}

export default async function AdminTrackRecordPage() {
  if (!(await isAdminSession())) redirect('/wallet');

  const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    db: { schema: 'invest' },
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const [{ data: published }, { data: segments }, { data: recent }] = await Promise.all([
    admin.from('trade_opportunities').select('status, r_multiple, published_at').eq('edge_shadow', false).not('published_at', 'is', null),
    admin.from('signal_segment_performance').select('*').order('trades', { ascending: false }),
    admin
      .from('trade_opportunities')
      .select('id, symbol, side, timeframe, source, status, exit_reason, r_multiple, cost_r, published_at, created_at, edge_shadow')
      .or('published_at.not.is.null,edge_shadow.eq.true')
      .order('created_at', { ascending: false })
      .limit(50),
  ]);

  const record = summarizeTrackRecord(published ?? []);
  const stats = [
    { label: 'Published', value: String(record.published) },
    { label: `Scored (public at ${MIN_SCORED_FOR_JUDGEMENT})`, value: `${record.scored} / ${MIN_SCORED_FOR_JUDGEMENT}` },
    { label: 'Wins / losses', value: `${record.wins} / ${record.losses}` },
    { label: 'Total R after costs', value: record.scored ? formatR(record.totalR) : '–' },
    { label: 'Average R per scored', value: record.averageR === null ? '–' : formatR(record.averageR) },
    { label: 'Not filled / open', value: `${record.notFilled} / ${record.open}` },
  ];

  return (
    <div className="flex flex-col gap-8">
      <div>
        <h2 className="text-white text-xl font-bold mb-1">Track record</h2>
        <p className="text-gray-400 text-sm">
          {record.enoughToJudge
            ? 'Shown publicly on the landing page.'
            : `Hidden from the landing page until ${MIN_SCORED_FOR_JUDGEMENT} published signals are scored.`}
          {' '}Published signals only; shadow signals are in the segment table and the list below.
        </p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
        {stats.map((s) => (
          <div key={s.label} className="bg-white/5 border border-white/10 rounded-2xl p-5">
            <div className="text-2xl font-bold text-white">{s.value}</div>
            <div className="text-xs text-gray-400 mt-1">{s.label}</div>
          </div>
        ))}
      </div>

      <div>
        <h3 className="text-white font-semibold mb-3">By segment</h3>
        <div className="overflow-x-auto rounded-2xl border border-white/10">
          <table className="w-full">
            <thead className="bg-white/5">
              <tr>
                {['Source', 'Symbol', 'TF', 'Side', 'Setup', 'Published', 'Shadow', 'Unfilled', 'Wins', 'Expectancy', 't', 'Total R', 'Avg cost'].map((h) => (
                  <th key={h} className={head}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(segments ?? []).map((s: any, i: number) => (
                <tr key={i} className="border-t border-white/5 text-gray-200">
                  <td className={cell}>{s.source}</td>
                  <td className={cell}>{s.symbol}</td>
                  <td className={cell}>{s.timeframe}</td>
                  <td className={cell}>{s.side}</td>
                  <td className={cell}>{s.setup_type ?? '–'}</td>
                  <td className={cell}>{s.trades}</td>
                  <td className={cell}>{s.shadow_trades}</td>
                  <td className={cell}>{s.unfilled}</td>
                  <td className={cell}>{s.wins}</td>
                  <td className={`${cell} ${rClass(s.expectancy_r)}`}>{fmtR(s.expectancy_r)}</td>
                  <td className={cell}>{s.t_stat === null ? '–' : Number(s.t_stat).toFixed(2)}</td>
                  <td className={`${cell} ${rClass(s.total_r)}`}>{fmtR(s.total_r)}</td>
                  <td className={cell}>{fmtR(s.avg_cost_r)}</td>
                </tr>
              ))}
              {!segments?.length && (
                <tr><td className={`${cell} text-gray-500`} colSpan={13}>No scored segments yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div>
        <h3 className="text-white font-semibold mb-3">Latest 50 published and shadow signals</h3>
        <div className="overflow-x-auto rounded-2xl border border-white/10">
          <table className="w-full">
            <thead className="bg-white/5">
              <tr>
                {['Created (UTC)', 'Symbol', 'Side', 'TF', 'Source', 'Kind', 'Status', 'Exit', 'Net R', 'Cost'].map((h) => (
                  <th key={h} className={head}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {(recent ?? []).map((r: any) => (
                <tr key={r.id} className="border-t border-white/5 text-gray-200">
                  <td className={cell}>{new Date(r.created_at).toISOString().slice(0, 16).replace('T', ' ')}</td>
                  <td className={cell}>{r.symbol}</td>
                  <td className={cell}>{r.side}</td>
                  <td className={cell}>{r.timeframe ?? '–'}</td>
                  <td className={cell}>{r.source ?? '–'}</td>
                  <td className={cell}>{r.published_at ? 'Published' : 'Shadow'}</td>
                  <td className={cell}>{r.status}</td>
                  <td className={cell}>{r.exit_reason ?? '–'}</td>
                  <td className={`${cell} ${rClass(r.r_multiple)}`}>{fmtR(r.r_multiple)}</td>
                  <td className={cell}>{fmtR(r.cost_r)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
