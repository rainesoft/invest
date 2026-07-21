fetch("https://mt-client-api-v1.london.agiliumtrade.ai/users/current/accounts/a9991586-e9fe-4988-899e-0cc9c2103dc7/symbols/XAUUSD/current-quote", {
  headers: { "auth-token": "REDACTED_JWT" }
})
.then(res => res.text())
.then(console.log);
