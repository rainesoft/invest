import { createClient } from '@supabase/supabase-js';

const supabaseUrl = 'https://ktezlusdkqlfdwqrldtn.supabase.co';
const supabaseKey = 'REDACTED_JWT';

const supabase = createClient(supabaseUrl, supabaseKey);

async function check() {
  const { data, error } = await supabase.from('users').select('*');
  if (error) {
    console.error("users table error:", error.message);
  } else {
    console.log("users table data:", data);
  }
}

check();
