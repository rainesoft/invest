const { createClient } = require('@supabase/supabase-js');
const supabase = createClient('https://ktezlusdkqlfdwqrldtn.supabase.co', 'REDACTED_JWT');

async function run() {
  const { error } = await supabase.rpc('rpc_expire_stale_opportunities');
  if (error) console.error("Error sweeping:", error.message);
  else console.log("Sweep completed manually!");
}
run();
