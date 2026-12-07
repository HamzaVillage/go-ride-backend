# Veevo Tech CPAAS v3 OTP

`services/otpDelivery.js` replaces the previous provider in legacy auth, mobile rider/driver login and signup, password reset, and city-to-city auth. Existing verification, expiry, resend rules and app-store review-account bypasses remain unchanged.

Set server environment variables:

```dotenv
VEEVO_API_KEY=your_veevotech_key
VEEVO_SENDER_ID=Default
VEEVO_HEADER_ID=
```

Obtain the API key from Veevo Tech / VT OneID. Use the account's approved Sender ID if a default sender is not configured. Header ID is optional and only needed for a whitelisted header on a shared short code. For voice OTP, set the sender to `VT-vOTP` only if enabled for the account; the default integration sends SMS.

The backend generates a cryptographically random six-digit code and submits JSON to `https://api.veevotech.com/v3/sendsms`. Phone numbers use `+923xxxxxxxxx`. Only `STATUS=SUCCESSFUL` with a `MESSAGE_ID` returns the code internally to the existing auth service for persistence and verification. Provider acceptance does not guarantee handset delivery. No delivery webhook or paid MNP lookup is enabled.

Missing credentials stop delivery, with no fallback to the old provider. Requests time out after 10 seconds and are not automatically retried. Safe errors replace Axios request details so credentials are not exposed.

After configuring credentials, deploy/restart the backend and test SMS receipt plus OTP verification for login, signup, resend, reset and driver login on an authorized number. Ensure sufficient Veevo balance, an approved sender and the backend's outbound IP whitelisted if your Veevo account restricts API traffic by IP. No database migration or mobile API change is needed.
