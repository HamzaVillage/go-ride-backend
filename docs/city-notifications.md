# City-targeted admin push notifications

The Notifications screen keeps the existing all-city and specific-recipient flows
and adds a City selector plus the City-to-City drivers audience. Choose riders,
normal drivers, City-to-City drivers or Everyone, then a city or All cities.
Review notification fetches a read-only device-count estimate and displays the
resolved city and audience before the existing explicit send confirmation.

City membership uses users.City for riders, drivers.city for normal drivers, and
city_to_city_drivers.home_city_id for intercity drivers. City IDs must exist in the
city table. Text cities are compared after trimming and ignoring case; unmatched
or missing city values are excluded from city-scoped campaigns. This is saved
profile/home city targeting, not GPS/current-location targeting. Intercity tokens
come from the linked personal user, with its source normal-driver token as a
fallback. Personal/deleted-account filters exclude staff/deleted user accounts.
Driver application approval status is not a new campaign filter.

Everyone combines all three audiences. Blank tokens are ignored, and token
comparison/deduplication is case-sensitive, including across audience branches.
Push delivery is bounded to 20 concurrent attempts and does not hold a DB
connection while sending. The existing provider wrapper does not return confirmed
delivery, so counts mean targeted devices, not delivered messages. Recipients are
evaluated again at send time. Neither previews nor broadcasts retry automatically.
The existing unknown-delivery feedback remains after send timeouts/server errors.

Endpoints:
- GET /notification/options: existing Notifications can_view permission; city list.
- POST /notification/preview: can_add permission; count and resolved city only.
- POST /notification/send: can_add permission; existing response contract.

The body retains target=all|role|specific, role=rider|user|driver, userId, isDriver,
title, body and optional primitive data. New role=city_to_city_driver and optional
cityId apply to role/all targeting. A city filter with a specific recipient is
rejected rather than broadened. The UI clears city scope when switching to a
specific recipient. Title/message/data and numeric IDs are validated server-side.
Existing configured service-key integrations retain their existing authority;
signed employee sessions always use current database-backed screen permissions.
Responses are private/no-store. Tokens are never returned to the admin frontend.

Deploy the backend and admin frontend together. No database migration is needed.

Verification: 449 backend tests passed, one skipped; 21 admin tests passed; three
mocked Playwright tests passed; admin production build passed. Read-only previews
also ran against the configured local DB. No real push notifications were sent.
