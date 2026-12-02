CREATE TABLE IF NOT EXISTS mobile_refresh_sessions (
 id CHAR(36) NOT NULL PRIMARY KEY,
 user_id INT NOT NULL,
 active_mode VARCHAR(32) NOT NULL,
 token_hash CHAR(64) NOT NULL UNIQUE,
 previous_token_hash CHAR(64) NULL,
 previous_valid_until_ms BIGINT NULL,
 rotation_response LONGTEXT NULL,
 expires_at_ms BIGINT NOT NULL,
 revoked_at_ms BIGINT NULL,
 created_at_ms BIGINT NOT NULL,
 KEY ix_mobile_refresh_previous (previous_token_hash),
 KEY ix_mobile_refresh_owner (user_id,revoked_at_ms)
) ENGINE=InnoDB;
