# Three-minute ride search and rickshaw selection

One ride searches for cars first. With DB bounds of 5/12 km, search starts at
5 km, expands to 10 km after 30 seconds, and reaches 12 km after 60 seconds.
After 180 seconds the rider can add eligible car categories or a rickshaw. The
rickshaw selection window lasts 60 seconds; if no rickshaw is added, the backend
cancels the request at 240 seconds even when the rider has closed the app.

Adding AC after Mini keeps Mini active at its previously confirmed price. Adding
Premium later searches Mini, AC and Premium simultaneously. Added categories
immediately use the already-expanded radius. The one-minute rickshaw deadline
does not extend when other categories are added or the rider taps continue.

## Pricing and safety

- The original category keeps the agreed fare, including any explicit fare raise.
- Each added category is calculated from its active DB rate, the shared fare
  policy, current server-controlled Karachi peak/night schedule, and a route
  verified from the stored pickup/drop-off coordinates. Searching is not billed
  as waiting time. The category card shows the payable amount before Add.
- Added categories preserve the ride's reserved rider promotion and original
  discount cap. Listing/adding options does not reserve extra offers. The final
  accepted category's gross fare, discount, payable, platform fee and verified
  route distance/duration are saved within the existing acceptance transaction.
- Quote tokens are scoped to the authenticated rider, ride and search revision,
  signed with a separate HMAC domain using JWT_SECRET, and valid for two minutes.
  Rate/policy/discount changes require reviewing a refreshed quote. The app never
  automatically accepts a changed price.
- Add/Continue and accept/cancel serialize on the same ride row. Duplicate adds
  do not duplicate categories or keep extending deadlines. Driver acceptance
  retains the driver's lock and busy/online/category/radius/wallet checks.
- Acceptance and cancellation remove offers from every selected category room.
  The winner's category and price are reflected in rider recovery/history and
  driver earnings through the existing ride record and settlement flow.

## AC drivers serving Mini rides

An approved AC driver may serve AC and Mini requests. Mini drivers remain
Mini-only; Premium, Bike, Bike-Delivery and Auto-Rickshaw eligibility is unchanged.
`rideCategoryModel` owns the shared eligibility and offer-preference rules used
by socket dispatch, nearby polling, acceptance, and map/ETA lookup. Socket rooms
and Redis presence retain the driver's actual approved vehicle type; Mini
lookups include the AC room/index instead of relabeling those cars as Mini.

When one request searches Mini and AC, AC drivers receive one preferred AC offer.
Mini-only requests are offered at the stored Mini fare, discount and platform
fee. Both categories retain the existing freshness, radius, ownership, driver
availability, busy-ride and wallet checks. Acceptance/cancellation clear offers
from the AC room as well when the booked service is Mini.

The mobile accept payload includes `offer_category` from the displayed card.
The server verifies it against the approved driver category and the rider's
stored selected categories. This prevents a displayed Mini offer changing to an
AC fare if the customer adds AC before the driver confirms. Older clients that
omit the field receive the server's preferred eligible offer. Release the
updated backend and mobile JavaScript together; this eligibility change needs
no additional database migration or native dependencies.

Nearby map responses keep `vehicle_type` as the actual car category and add
`service_categories` (AC cars: `["ac", "mini"]`). Mini pickup ETA uses those
eligible AC drivers; an unfiltered map deduplicates cars across service lookups.
Rider tracking displays the actual vehicle category separately from the fare of
the booked service.

## Deployment

Apply storage changes **before** deploying the updated backend. Use the checkout's
existing environment configuration; never put server keys in the mobile app.

```sh
npm run setup:ride-search-categories -- --check
npm run setup:ride-search-categories -- --apply
```

The runner targets the repository's MariaDB 10.5 schema and checks that users,
drivers and ride_history use InnoDB before any mutation. Row locking requires
transactions and InnoDB: https://mariadb.com/docs/server/reference/sql-statements/data-manipulation/selecting-data/for-update
It does not convert table engines. The existing driver/ride locking migration
is `db/migrations/enable_driver_ride_locking.sql`; engine changes need their own
operational review. The additive migration is idempotent because MariaDB DDL
commits separately and an interrupted setup may need to be rerun.

Added storage:

- ride_history.Search_Categories: JSON snapshots; NULL existing rides fall back
  to their original agreed category.
- Search_Next_Prompt_Seconds: elapsed seconds from CreatedAt; initially 180.
- Search_Revision: detects stale or concurrent changes.
- vehicle_fare_rate.Search_Family: Mini/AC/Premium and their existing Ride-prefixed
  labels are seeded as car; bike/rickshaw stay separate. Other types default to
  other. Explicitly assign any additional car types to car before rollout.
- A bounded-worker query index on ride status, assigned driver and ride ID.

No existing base fares, per-km prices, wallets, or min/max radius values are
updated. Review family assignments and the migration's DDL impact before applying
it to the configured database. The migration has not been applied by Codex.

The quote service needs the existing server GOOGLE_MAPS_API_KEY for Routes API
route verification, plus JWT_SECRET. If verification is unavailable, category
addition fails with retry feedback; the original search continues.

Deploy all backend workers together: an old worker must not keep its previous
short automatic-expiry policy running alongside the new workers. Release the
updated mobile JavaScript too. Previously cancelled rides remain cancelled.

If searches still end at 90 seconds, verify that every deployed API/search worker
is running this checkout and has restarted after deployment. Applying the schema
alone does not replace running code. For car searches, Mini/AC/Premium variants
can be added immediately. At three minutes, Bike/Rickshaw categories become
available for one minute. The search auto-cancels server-side if no Bike or
Rickshaw category is added by then, even if the rider closes the app. Adding
any category restarts its three-minute timer. Adding either cross-vehicle family
keeps the request active until acceptance or explicit cancellation.
The mobile client verifies legacy ride_search_exhausted socket
events against the authenticated search-status endpoint before dismissing a
search; Requested searches and verification failures remain on screen. A ride
actually cancelled by an older backend remains cancelled and must not be silently
resurrected by the client.

Earlier diagnosis on the configured DB: rides 982–985 had category snapshots
and a 300-second prompt deadline, but were cancelled by System with
NO_DRIVER_AVAILABLE at 80–81 seconds. The ngrok app route correctly reached the
updated local backend and returned the then-current duration before the DB status
changed. No DB events or cancellation triggers were found; database sessions
also existed from another server. This points to a legacy worker sharing the DB,
although its exact remote process has not been inspected.

`db/migrations/guard_persistent_ride_search.sql` adds a narrowly scoped BEFORE
UPDATE guard: it rejects System/NO_DRIVER_AVAILABLE cancellation of Requested,
unassigned rides with a non-NULL category snapshot. Explicit user/driver
cancellation, acceptance and old NULL-snapshot rides keep their normal behavior.
The setup runner now includes this guard as a single compound SQL statement.
Installing it requires the DB TRIGGER privilege. The old worker will receive a
SQLSTATE 45000 error instead of cancelling these searches; it still needs to be
stopped or upgraded. It does not restore previously cancelled rides.

The guard has source-level migration tests. Live installation was blocked by
automatic approval review pending explicit approval for this shared DB change;
it has not been applied or live-validated by Codex.

## API contract

- GET /ride/search/:rideId retains status and adds search.selected_categories,
  expansion_available, revision, radius_km and remaining_seconds. Ownership is
  checked. No-driver cancellation is retained only for previously cancelled rides.
- GET /ride/search/:rideId/categories returns signed, eligible, unselected car
  quotes after the prompt deadline. It is read-only and does not hold a database
  connection while waiting for routing. It rechecks the ride afterwards.
- POST /ride/search/:rideId/categories takes {quote}; it atomically appends one
  category and moves the next prompt forward. Repeating the same add is safe.
- POST /ride/search/:rideId/continue takes {revision}; it preserves every selected
  category and fare and advances an eligible prompt once.

## Dispatch and verification

The existing bounded worker reuses category socket lists within a batch, caches
DB eligibility briefly, and tracks per-driver/category/fare deliveries to suppress
repeated worker alerts. Cursor continuation batches run without an extra two-second
pause per page. Newly online drivers remain discoverable through the worker and
nearby polling. Socket delivery is still best-effort; the driver's existing
ride-ID deduplication and authoritative polling remain in place. No new transport
or permanent per-ride JavaScript timers are introduced.

Automated checks cover radius/deadline boundaries, persisted recovery, category
and rider authorization, signature/expiry/stale-price rejection, duplicate adds,
category-specific driver payloads, Mini/AC/Premium winning fares, reserved discounts,
rollback, and category-add/accept/cancel races. HTTP/socket and transaction tests
use mocked infrastructure; the row-locking test double does not replace an actual
MariaDB/device integration check. Live multi-device and deployment load tests are
still required before treating the flow as production-verified.

Local verification: backend 431 passed, one skipped; mobile 154 tests passed
across 31 suites. The existing App.test.tsx suite cannot load because Jest does
not transform the navigation package's ESM export. The Android production
JavaScript bundle also completed. These checks did not apply the migration or
exercise a live database/device.
