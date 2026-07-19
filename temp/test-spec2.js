async function run() {
  const baseUrl = "https://mt-client-api-v1.new-york.agiliumtrade.ai";
  const accountId = "a9991586-e9fe-4988-899e-0cc9c2103dc7";
  const token = "REDACTED_JWT";
  
  const res = await fetch(`${baseUrl}/users/current/accounts/${accountId}/symbols/XAUUSD/specification`, {
    headers: { "auth-token": token }
  });
  const data = await res.json();
  console.log("XAUUSD spec:", JSON.stringify({ contractSize: data.contractSize }, null, 2));

  const res2 = await fetch(`${baseUrl}/users/current/accounts/${accountId}/symbols/US30/specification`, {
    headers: { "auth-token": token }
  });
  const data2 = await res2.json();
  console.log("US30 spec:", JSON.stringify({ contractSize: data2.contractSize }, null, 2));
}
run();
