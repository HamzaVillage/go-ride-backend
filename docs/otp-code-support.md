# OTP Code support screen

Employee function 17 maps to otp_codes at /otp-codes. The new GET /admin/otp-codes
endpoint uses the existing signed employee session and requires a live can_view
grant, including active employee/role/function/assignment flags. Sidebar and direct
navigation use the same screen key. Existing super-administrator access semantics
remain in effect. Franchise-scoped staff retain their existing restricted catalog.
No role receives OTP permissions automatically.

The screen lists current otp_verifications rows, newest first, with phone, numeric
code, purpose, status, attempts, sent time and expiry in Pakistan time. Phone search,
status filters, 50-row pagination, manual refresh and ten-second active-tab polling
are supported. Verified/expired rows are labelled; rows removed by existing OTP
cleanup or verification flows are no longer available. This is a read-only screen;
it does not generate, resend, extend, verify or change codes.

Current authentication flows store numeric codes in otp_hash. The API projects only
explicit support fields and exposes numeric 4–8 digit values as code; future hashes
are reported as unavailable rather than exposed. Registration payloads, password
fields and provider credentials are never returned. Responses are private/no-store,
OTP query results are not persisted, and unused OTP cache entries expire immediately.
Existing logout/cache reset and role revocation flows still apply.

Deploy backend and admin frontend together. On an existing target database run:

    npm run setup:otp-code-function -- --apply

Then open Employee access -> Roles, select the intended role and enable View for
OTP Code. Other action flags are unnecessary because this screen has no mutations.
The local configured DB was seeded with this function; no live database was modified.
Fresh employee-access installs also seed it in add_employee_access.sql.

Validation: 443 backend tests passed, one skipped; 20 admin tests passed; production
build passed. Two mocked Playwright browser tests verified view-only access, phone
search, refresh, mobile layout, hidden navigation and blocked direct navigation for
roles without access. HTTP regression tests verify anonymous/unauthorized denial,
no-store responses and support-only projection. No real OTP codes were fetched or
used for verification during these checks.
