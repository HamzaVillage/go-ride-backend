-- Stop older workers sharing this DB from expiring category-based searches.
-- Explicit rider/driver cancellation and acceptance retain their normal paths.
CREATE TRIGGER IF NOT EXISTS guard_persistent_ride_search
BEFORE UPDATE ON ride_history
FOR EACH ROW
BEGIN
    IF OLD.Search_Categories IS NOT NULL
       AND OLD.Ride_Status = 'Requested'
       AND OLD.Driver_ID_Fk IS NULL
       AND NEW.Ride_Status = 'Cancelled'
       AND NEW.Cancelled_By = 'System'
       AND NEW.Cancellation_Reason = 'NO_DRIVER_AVAILABLE' THEN
        SIGNAL SQLSTATE '45000'
            SET MESSAGE_TEXT = 'Persistent ride search cannot be expired by a legacy worker';
    END IF;
END
