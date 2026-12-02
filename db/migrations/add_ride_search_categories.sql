-- Additive, MariaDB 10.5-compatible. Apply before deploying multi-category search.
ALTER TABLE ride_history
    ADD COLUMN IF NOT EXISTS Search_Categories JSON NULL,
    ADD COLUMN IF NOT EXISTS Search_Next_Prompt_Seconds INT NOT NULL DEFAULT 300,
    ADD COLUMN IF NOT EXISTS Search_Revision INT NOT NULL DEFAULT 0;
ALTER TABLE vehicle_fare_rate ADD COLUMN IF NOT EXISTS Search_Family VARCHAR(24) NULL;
-- Seed the car categories exposed by the current fare endpoint.
-- Additional car types must be explicitly assigned to the car family.
UPDATE vehicle_fare_rate SET Search_Family = CASE
    WHEN LOWER(TRIM(Vehicle_Type)) IN ('bike','motorbike','motorcycle','ride bike') THEN 'bike'
    WHEN LOWER(TRIM(Vehicle_Type)) LIKE '%rickshaw%' THEN 'rickshaw'
    WHEN LOWER(TRIM(Vehicle_Type)) IN ('mini','ac','premium','ride mini','ride ac','ride premium') THEN 'car'
    ELSE 'other' END WHERE Search_Family IS NULL;

ALTER TABLE ride_history ADD INDEX IF NOT EXISTS idx_ride_search_dispatch (Ride_Status, Driver_ID_Fk, Ride_ID_Pk);
