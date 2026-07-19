const { Client } = require('pg');

const client = new Client({
  connectionString: 'postgres://postgres.ktezlusdkqlfdwqrldtn:ux!LpiLm%23!**8b2@aws-0-us-east-1.pooler.supabase.com:6543/postgres'
});

async function run() {
  await client.connect();
  console.log('Setting config on role...');
  // Let's try ALTER ROLE postgres
  await client.query(`ALTER ROLE postgres SET "app.settings.cron_secret" = 'REDACTED_JWT';`);
  console.log('Success!');
  await client.end();
}

run().catch(console.error);
