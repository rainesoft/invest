const { createClient } = require('@supabase/supabase-js');
const supabase = createClient('https://ktezlusdkqlfdwqrldtn.supabase.co', 'REDACTED_JWT');

async function test() {
  console.log("Invoking agent-scalper for BTCUSD 4H...");
  const { data, error } = await supabase.functions.invoke('agent-scalper', {
    body: { symbol: "BTCUSD", timeframe: "4H" }
  });
  if (error) console.error("Error:", error);
  else console.log("Success:", data);
}
test();
