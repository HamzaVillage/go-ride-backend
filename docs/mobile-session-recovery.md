# Mobile session recovery and Urdu drawers

Deploy the backend migration before the new authentication routes/app:

```sh
npm run setup:mobile-refresh -- --apply
```

Keep the same `JWT_SECRET` across PM2 restarts and instances. Do not generate it on startup. Missing signing configuration now returns HTTP 503; it no longer falls back to a public default key. Restarting Node with the same key does not invalidate an access JWT.

The new `mobile_refresh_sessions` table stores SHA-256 refresh-token hashes. A successful OTP login returns the existing 30-day access JWT and a rotating refresh token with a sliding 90-day expiry. Rotation locks the row. A one-minute encrypted response cache allows the previous token to retry a lost response without creating competing tokens. Refresh revalidates the personal account and mode through the existing session service. Sign-out revokes the refresh session; an already issued access JWT remains valid until expiry, as before. Offline sign-out clears the device immediately, but server revocation needs connectivity.

Existing valid sessions bootstrap refresh credentials through authenticated `/auth/mobile-session`. Bootstrap retries every minute and on foreground while credentials are missing. Already expired legacy sessions without a refresh token must sign in once. Backend outages, timeouts, business 401 responses and failed refresh responses without `REFRESH_INVALID` preserve device login. Genuine invalid/revoked/expired refresh credentials require sign-in. Concurrent requests share one refresh. Session generation guards prevent responses from an old account/mode from replacing a newer login, and a rejected retried request cannot loop forever. Automatic general network retries apply only to read methods; mutations require an explicit user retry.

Urdu keeps the root Yoga layout and navigation transforms consistently LTR. The drawer side and content direction are set explicitly to avoid the library offset caused by mixing physical layout and locale direction. Customer, driver and city-to-city drawers use a right-side drawer for Urdu, responsive width, reversed content rows and wrapping labels. Changing language does not remount the navigation tree. Urdu glyphs get sufficient line height; phone numbers, IDs and money remain LTR.

Verification: focused mobile regression tests, backend suite, local MariaDB concurrent rotation/revocation check, and iOS JavaScript bundle. No production deployment or production database changes are performed by this work.
