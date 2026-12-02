# City-to-city document completion in admin

In City-to-City Drivers, open Review application and use Add or replace required
 documents. Draft, pending and rejected applications expose four identity slots
(photo, CNIC front/back, licence) and a registration slot for each active vehicle.
Existing documents retain their authenticated preview. Uploading returns the
application to pending review and offline; it does not automatically approve it.

POST /admin/city-to-city-drivers/:id/documents/:type accepts multipart form fields
`document`, `expected_document_id` (empty for a missing document) and `vehicle_id`
for vehicle_registration. The existing signed employee session and can_edit
permission apply. The service rechecks access, locks the driver row, rejects
active trips and approved/suspended profiles, checks vehicle ownership, and
rejects stale revisions before storing the file. Replacements append a pending
revision without deleting the former file or changing the driver's city profile.

Files follow existing storage policy: maximum 8 MB, content-signature validation,
JPEG/PNG/WebP/AVIF and PDF (photo must be an image); identity documents are private.
The existing approval transaction still requires every current unexpired identity
and active-vehicle registration document. Uploaded files do not bypass that check.
RTK Query invalidation refreshes the application and directory after upload.

Deploy the updated backend route/service and admin frontend together. This feature
uses the existing city_to_city_driver_documents table and requires no new schema.

Verification: focused backend tests cover missing fifth document -> successful
approval, permissions, vehicle ownership, stale writes, active trips, status gates,
file rejection and retaining prior revisions. Admin slot tests and production build
passed. Browser regression was added but could not run because the sandbox denied
binding the Playwright dev server to 127.0.0.1:5187. No live driver documents or
approval states were changed during verification.
