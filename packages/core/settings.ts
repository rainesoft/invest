import { SupabaseClient as BaseSupabaseClient } from "npm:@supabase/supabase-js@2.108.2";

// Accept a client bound to any schema (the functions use the invest schema).
// deno-lint-ignore no-explicit-any
type SupabaseClient = BaseSupabaseClient<any, any, any>;

export async function isAutoTradingEnabled(supabase: SupabaseClient): Promise<boolean> {
  try {
    const { data, error } = await supabase
      .from("system_settings")
      .select("value")
      .eq("key", "auto_trading_enabled")
      .single();
      
    // Fail closed, as agent-trade does: a missing row or a query error keeps trading paused.
    if (error || !data) return false;
    return data.value === true || data.value === "true";
  } catch (err) {
    console.error("[Settings] Error fetching auto_trading_enabled:", err);
    return false;
  }
}

export async function getTradingSymbols(supabase: SupabaseClient): Promise<string[] | null> {
  try {
    const { data, error } = await supabase
      .from("system_settings")
      .select("value")
      .eq("key", "trading_symbols")
      .single();
      
    if (error || !data || !Array.isArray(data.value)) return null;
    return data.value;
  } catch (err) {
    console.error("[Settings] Error fetching trading_symbols:", err);
    return null;
  }
}
