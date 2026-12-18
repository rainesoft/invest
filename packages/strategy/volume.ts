// Relative volume (RVOL): the volume of the latest bar against the average of the bars before it.

export interface VolumeSurgeResult {
  volume_ratio: number | null;
  volume_surge: boolean;
  volume_regime: 'VERY_HIGH' | 'HIGH' | 'NORMAL' | 'LOW' | 'ANEMIC';
}

const NEUTRAL: VolumeSurgeResult = { volume_ratio: 1.0, volume_surge: false, volume_regime: 'NORMAL' };

/** Bar length in ms: the smallest positive gap between recent bar opens (weekend gaps are larger). */
export function barIntervalMs(timestamps: string[]): number | null {
  let best: number | null = null;
  for (let i = Math.max(1, timestamps.length - 10); i < timestamps.length; i++) {
    const gap = Date.parse(timestamps[i]) - Date.parse(timestamps[i - 1]);
    if (Number.isFinite(gap) && gap > 0 && (best === null || gap < best)) best = gap;
  }
  return best;
}

/** True while the newest bar's period has not ended, so its volume is still accumulating. */
export function newestBarIsForming(timestamps: string[] | undefined, nowMs: number = Date.now()): boolean {
  if (!timestamps || timestamps.length < 2) return false;
  const interval = barIntervalMs(timestamps);
  const open = Date.parse(timestamps[timestamps.length - 1]);
  return interval !== null && Number.isFinite(open) && open + interval > nowMs;
}

/**
 * RVOL of the latest completed bar. The agents run a minute or two into a new candle, so the newest
 * bar usually holds a sliver of a normal bar's volume; measuring it would always read "anemic".
 * When `timestamps` show the newest bar is still forming, it is left out.
 */
export function detectVolumeSurge(
  volume?: number[],
  period = 20,
  timestamps?: string[],
  nowMs: number = Date.now(),
): VolumeSurgeResult {
  if (!volume || volume.length === 0 || !volume.some(v => v > 0)) return NEUTRAL;

  const vols = newestBarIsForming(timestamps, nowMs) ? volume.slice(0, -1) : volume;
  const n = vols.length;
  const currentVol = vols[n - 1] || 0;
  const lookback = Math.min(period, n - 1);
  if (lookback <= 0) return NEUTRAL;

  let sum = 0;
  for (let i = n - 1 - lookback; i < n - 1; i++) sum += vols[i] || 0;
  const avgVol = sum / lookback;
  if (avgVol <= 0) return NEUTRAL;

  const ratio = Number((currentVol / avgVol).toFixed(2));
  let volume_regime: VolumeSurgeResult['volume_regime'] = 'NORMAL';
  if (ratio >= 2.0) volume_regime = 'VERY_HIGH';
  else if (ratio >= 1.4) volume_regime = 'HIGH';
  else if (ratio >= 0.7) volume_regime = 'NORMAL';
  else if (ratio >= 0.4) volume_regime = 'LOW';
  else volume_regime = 'ANEMIC';

  return { volume_ratio: ratio, volume_surge: ratio >= 1.5, volume_regime };
}
