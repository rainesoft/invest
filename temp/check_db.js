import { createClient } from '@supabase/supabase-js';

const supabaseUrl = 'https://ktezlusdkqlfdwqrldtn.supabase.co';
const supabaseKey = 'REDACTED_JWT';

const supabase = createClient(supabaseUrl, supabaseKey);

async function check() {
  const { data, error } = await supabase.from('market_data_pti').select('symbol, timeframe');
  if (error) {
    console.error(error);
    return;
  }
  
  const counts = data.reduce((acc, row) => {
    const key = `${row.symbol} ${row.timeframe}`;
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});
  
  console.log("Market Data Counts:");
  console.log(counts);
}

check();
