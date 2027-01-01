# GoRide Food local pilot

The pilot uses a dedicated MariaDB schema named `goride_food_local` and fixture GoRide accounts. The pilot commands connect through a Unix socket and bind the web server to loopback. They do not read the production database environment file.

## Run

With MariaDB installed, initialise a private local data directory and run MariaDB with TCP networking disabled. Run the database command in its own terminal.

```sh
mkdir -p /private/tmp/goride-food-local
mariadb-install-db --no-defaults --datadir=/private/tmp/goride-food-local/data --auth-root-authentication-method=normal --skip-test-db
mariadbd --no-defaults --skip-networking --datadir=/private/tmp/goride-food-local/data --socket=/private/tmp/goride-food-local/db.sock --pid-file=/private/tmp/goride-food-local/db.pid
```

The install command is needed for a new directory. If the isolated server is already running, use its existing socket. Use `FOOD_LOCAL_DB_SOCKET` to configure a different local socket.

From `goRide-Backend`, run:

```sh
npm run setup:food:local
npm run food:local
```

Open [the local Food pilot](http://127.0.0.1:4107). Set `FOOD_LOCAL_PORT` if port 4107 is in use. The setup uses the repository's schema-only GoRide SQL file to establish existing table definitions before installing Food tables. The development server seeds synthetic accounts, restaurants, menus and promotions. Repeated startup preserves orders.

## Exercise the flows

Open the customer, restaurant and bike views in separate tabs to see updates at each step.

1. In **Customer**, search for Zinger or Burger House. Select Large and Extra cheese, request a quote and place the COD order. The seeded 3.6 km address is eligible for Burger House's 4 km road limit. The 4.3 km address is outside that limit.
2. In **Restaurant**, enable order sound, accept the order with five minutes prep, and mark it Ready. The tablet inbox refreshes while open. The restaurant can mark items sold out from Menu availability.
3. In **Bike driver**, go online, accept the offer and tap **Arrived at restaurant**. Give the pickup code displayed in the driver view to Restaurant staff. Restaurant enters it and confirms handoff. The driver confirms pickup, collects COD, and uses the customer PIN to complete delivery.
4. Repeat with **Self Pickup**. Once Ready, the customer sees a collection code. Restaurant staff verifies it, records counter payment and completes collection.
5. In **Ops**, check order status and cash figures. Open a completed order’s cash count, record the counted amount and add a note for any difference. Register a test branch to try a different coverage limit or fulfillment mode. The branch uses the Gulberg fixture pin and starts with one test menu item. Choose the branch from the restaurant inbox selector.

Run the HTTP integration test against the isolated database:

```sh
FOOD_LOCAL_TEST=1 node --test tests/food-local.test.js
```

Run the integration test before placing interactive orders or while all other pilot orders are complete. The fixture users and their orders are shared by the integration test and the web pilot.

## Pilot boundaries

The routing adapter returns predefined results for the two test addresses. The local pilot uses synthetic role sessions, authenticated foreground sockets with a polling fallback, and an in-browser restaurant sound. Live route quotes, background push, external backup contact notifications, prepaid payments, refunds, actual payout transfers and production activation require further integration. The local ledger supports COD, counter cash, item totals, discounts and recorded driver earnings. Ops can approve active bike drivers and reconcile local collections.

## Order exceptions and cost decisions

- The open restaurant inbox reminds staff at 45 seconds. At 90 seconds an unanswered order appears in the Ops exception queue. At 120 seconds the order expires and any reserved offer or unpaid cash record is released. Three missed orders within 30 minutes pause new orders for that branch. A manager can confirm readiness and resume the branch from the Restaurant tab. Manual Delivery and Self Pickup pauses are independent.
- A ready Delivery order without a bike gets 120 seconds to find one. When that window expires, Ops can retry assignment for another 120 seconds or cancel the order. A ready Self Pickup order displays a 30-minute collection window. A late pickup creates a case for review and a verified late collection closes that case.
- Customers can request cancellation or report an issue from order details. Restaurant staff and assigned drivers can report issues from their order views. The Ops queue links each case to the original order. An unavailable item is reviewed as an exception and the original cart is preserved.
- Ops cancellation of an accepted order requires a reason and explicit merchant and GoRide prepared-food cost amounts. Use zero where no cost applies. Cancellation after bike pickup also requires confirmation that the package is accounted for. The decision is an order-linked audit record without a transfer, refund or merchant payout. When money has been collected, use a payment case for reconciliation.
- Backup contact escalation is visible as an Ops case. Local testing uses the foreground inbox and order timeline. Live backup SMS, push, refunds and payouts require provider and commercial setup.

## Mobile and Admin local debug

`npm run food:local` also starts the standard GoRide HTTP routes and Socket.IO on the same port. Both native debug sessions and admin development sessions use the same isolated MariaDB schema as the Food pilot. Local mobile and staff sessions are stored separately from release sessions.

| Client | Local entry |
| --- | --- |
| Backend and Socket.IO | `http://127.0.0.1:4107`. The `/health/local` endpoint confirms the local database and core routes are available. |
| Admin panel | Run `npm run dev` in `Goridepaksitan_adminpanel` and open [local admin](http://127.0.0.1:5174). Vite proxies all API routes to port 4107. Sign in and open **Food Delivery** for the authenticated local Ops workspace. |
| React Native | Start Metro in `goRide` and launch a Debug build. The app uses the Metro loopback host or Android emulator alias. iOS Simulator can use localhost. For an Android device over USB, run `adb reverse tcp:8081 tcp:8081` and `adb reverse tcp:4107 tcp:4107`. Android emulators can also reach the backend at `10.0.2.2:4107`. |
| Restaurant | Open [the local restaurant inbox](http://127.0.0.1:4107/food-pilot/?surface=merchant) on the development machine. |

Use these synthetic accounts in the local environment:

| Role | Sign-in |
| --- | --- |
| Customer | `03000000001`, OTP `246810`. Open **Food Delivery** from GoRide Home. |
| Bike driver | `03000000002`, OTP `246810`. Open **Food Orders** from the driver's bottom navigation. Only active GoRide bike drivers approved for Food receive the tab. |
| Admin | `admin@goride.local`, password `GoRideLocal2026!`, security code `0000`. |

The mobile debug Food screen embeds the existing pilot with the signed-in GoRide mobile session. The admin Food page uses the signed-in staff session. Local OTPs are accepted only for the two seeded mobile phones and send no SMS. Push delivery, external payment, email and database backup exports are disabled in local debug. Maps and platform SDKs can still use their own services. Release builds retain their configured production endpoints. Keep port 4107 when using the mobile app or admin Vite proxy.


## Realtime verification

The local backend publishes authorized Food socket notifications to customer, restaurant, bike and Ops rooms. The clients refetch scoped records from the API after a notification or reconnect and poll periodically to recover missed updates. Customer order details link to the Android/iOS delivery map once the package is picked up. The map shows the assigned bike's most recent foreground GPS while it is fresh. The local quote still uses the configured test route.

Bike Offers lists live offers with countdown, pay and COD amounts. Accepting claims one assignment atomically. Declining removes the offer from that driver's inbox. The Active panel guides arrival, branch verification, pickup and customer PIN delivery. Completed shows recorded local delivery earnings. The zone payout estimate is frozen at checkout and earned on delivery. Ops cash counts are logged per order and distinguish driver COD from restaurant counter cash.

For the Android emulator delivery fixture, position the emulator near Gulberg with `adb emu geo fix 74.347 31.515`. Allow precise location in GoRide. The driver tab uses the device position and keeps it current while the app is in the foreground. The local integration tests also cover wrong codes, wrong actors, repeat requests, dispatch failure and merchant no-response handling.
