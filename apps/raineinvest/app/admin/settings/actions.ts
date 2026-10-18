'use server';

import { z } from 'zod';
import { assertAdmin } from '@lib/auth';
import { supabaseAdmin } from '@lib/supabase-admin';

const symbolsSchema = z
  .array(z.string().trim().toUpperCase().regex(/^[A-Z0-9._-]{1,20}$/))
  .min(1)
  .max(100);

export async function getTradingSymbolsAction(): Promise<string[]> {
  await assertAdmin();
  try {
    const { data, error } = await supabaseAdmin()
      .from('system_settings')
      .select('value')
      .eq('key', 'trading_symbols')
      .single();

    if (error || !data || !Array.isArray(data.value)) {
      return ["UKOIL", "EURUSD", "GBPUSD", "USDJPY", "US30", "NAS100"]; // Default fallback
    }
    return data.value;
  } catch (error) {
    console.error('[Admin Settings] Error fetching trading symbols:', error);
    return [];
  }
}

export async function updateTradingSymbolsAction(symbols: string[]): Promise<{ success: boolean; error?: string }> {
  await assertAdmin();
  const parsed = symbolsSchema.safeParse(symbols);
  if (!parsed.success) {
    return { success: false, error: 'Invalid symbol list' };
  }
  try {
    const { error } = await supabaseAdmin()
      .from('system_settings')
      .upsert({
        key: 'trading_symbols',
        value: [...new Set(parsed.data)],
        updated_at: new Date().toISOString()
      }, { onConflict: 'key' });

    if (error) throw error;
    return { success: true };
  } catch (error) {
    console.error('[Admin Settings] Error updating trading symbols:', error);
    return { success: false, error: 'Failed to update symbols' };
  }
}
