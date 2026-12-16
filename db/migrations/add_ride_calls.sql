-- One shared allowance for the entire app. Reruns never refill the balance.
CREATE TABLE IF NOT EXISTS app_call_balance (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    remaining_ms BIGINT UNSIGNED NOT NULL DEFAULT 0,
    remaining_minutes DECIMAL(18,6) GENERATED ALWAYS AS (remaining_ms / 60000) VIRTUAL,
    updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
    CONSTRAINT single_app_call_balance CHECK (id = 1)
) ENGINE=InnoDB;
INSERT IGNORE INTO app_call_balance (id, remaining_ms) VALUES (1, 1000 * 60000);

CREATE TABLE IF NOT EXISTS ride_calls (
    id CHAR(36) NOT NULL PRIMARY KEY,
    ride_id INT NOT NULL,
    caller_user_id INT NOT NULL,
    callee_user_id INT NOT NULL,
    client_request_id VARCHAR(64) NOT NULL,
    caller_socket_id VARCHAR(64) NOT NULL,
    callee_socket_id VARCHAR(64) NULL,
    state ENUM('created','ringing','connecting','connected','ended') NOT NULL DEFAULT 'created',
    created_at_ms BIGINT UNSIGNED NOT NULL,
    expires_at_ms BIGINT UNSIGNED NOT NULL,
    caller_connected_ms BIGINT UNSIGNED NULL,
    callee_connected_ms BIGINT UNSIGNED NULL,
    connected_at_ms BIGINT UNSIGNED NULL,
    accounted_at_ms BIGINT UNSIGNED NULL,
    caller_seen_ms BIGINT UNSIGNED NULL,
    callee_seen_ms BIGINT UNSIGNED NULL,
    billed_ms BIGINT UNSIGNED NOT NULL DEFAULT 0,
    ended_at_ms BIGINT UNSIGNED NULL,
    end_reason VARCHAR(32) NULL,
    offer_sdp MEDIUMTEXT NULL,
    caller_ice JSON NULL,
    UNIQUE KEY uniq_call_request (caller_user_id, client_request_id),
    KEY idx_call_state (state),
    KEY idx_call_ride (ride_id),
    KEY idx_call_caller (caller_user_id, created_at_ms),
    KEY idx_call_callee (callee_user_id, created_at_ms)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One cumulative usage entry per call, updated in the same transaction as the
-- balance. Neither endpoint nor retries can insert a second bill for a call.
CREATE TABLE IF NOT EXISTS ride_call_usage (
    call_id CHAR(36) NOT NULL PRIMARY KEY,
    deducted_ms BIGINT UNSIGNED NOT NULL,
    updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB;

-- App installations are registered by authenticated sockets, never arbitrary
-- user IDs from the device. Tokens are removed/rebound on logout/account switch.
CREATE TABLE IF NOT EXISTS ride_call_devices (
    device_id VARCHAR(64) NOT NULL PRIMARY KEY,
    user_id INT NOT NULL,
    platform ENUM('android','ios') NOT NULL,
    fcm_token VARCHAR(4096) NULL,
    voip_token VARCHAR(256) NULL,
    apns_sandbox TINYINT(1) NOT NULL DEFAULT 0,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    KEY idx_call_device_user (user_id, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
