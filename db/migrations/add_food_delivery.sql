CREATE TABLE IF NOT EXISTS food_restaurants (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_branches (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  restaurant_id INT UNSIGNED NOT NULL,
  name VARCHAR(160) NOT NULL,
  address VARCHAR(255) NOT NULL,
  latitude DECIMAL(9,6) NOT NULL,
  longitude DECIMAL(9,6) NOT NULL,
  delivery_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  pickup_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  max_delivery_metres INT UNSIGNED NOT NULL DEFAULT 4000,
  prep_minutes SMALLINT UNSIGNED NOT NULL DEFAULT 20,
  capacity SMALLINT UNSIGNED NOT NULL DEFAULT 10,
  INDEX (restaurant_id),
  FOREIGN KEY (restaurant_id) REFERENCES food_restaurants (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_branch_staff (
  branch_id INT UNSIGNED NOT NULL,
  user_id INT NOT NULL,
  role ENUM('manager','kitchen') NOT NULL,
  PRIMARY KEY (branch_id, user_id),
  INDEX (user_id, branch_id),
  FOREIGN KEY (branch_id) REFERENCES food_branches (id),
  FOREIGN KEY (user_id) REFERENCES users (User_ID_Pk)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_service_zones (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  boundary POLYGON NOT NULL,
  max_delivery_metres INT UNSIGNED NOT NULL DEFAULT 5000,
  max_travel_seconds INT UNSIGNED NOT NULL,
  base_fee_minor INT UNSIGNED NOT NULL,
  fee_per_km_minor INT UNSIGNED NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_branch_zones (
  branch_id INT UNSIGNED NOT NULL,
  zone_id INT UNSIGNED NOT NULL,
  PRIMARY KEY (branch_id, zone_id),
  FOREIGN KEY (branch_id) REFERENCES food_branches (id),
  FOREIGN KEY (zone_id) REFERENCES food_service_zones (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_branch_hours (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  branch_id INT UNSIGNED NOT NULL,
  fulfillment_type ENUM('delivery','pickup') NOT NULL,
  weekday TINYINT UNSIGNED NOT NULL,
  opens TIME NOT NULL,
  closes TIME NOT NULL,
  CHECK (weekday BETWEEN 1 AND 7 AND opens < closes),
  INDEX (branch_id, fulfillment_type, weekday),
  FOREIGN KEY (branch_id) REFERENCES food_branches (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_branch_hour_exceptions (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  branch_id INT UNSIGNED NOT NULL,
  fulfillment_type ENUM('delivery','pickup') NOT NULL,
  local_date DATE NOT NULL,
  opens TIME,
  closes TIME,
  CHECK ((opens IS NULL AND closes IS NULL) OR (opens IS NOT NULL AND closes IS NOT NULL AND opens < closes)),
  INDEX (branch_id, fulfillment_type, local_date),
  FOREIGN KEY (branch_id) REFERENCES food_branches (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_menu_categories (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  restaurant_id INT UNSIGNED NOT NULL,
  name VARCHAR(120) NOT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  FOREIGN KEY (restaurant_id) REFERENCES food_restaurants (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_menu_items (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  category_id INT UNSIGNED NOT NULL,
  name VARCHAR(160) NOT NULL,
  description VARCHAR(500) NOT NULL DEFAULT '',
  photo_url VARCHAR(500),
  price_minor INT UNSIGNED NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  FOREIGN KEY (category_id) REFERENCES food_menu_categories (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_branch_menu_items (
  branch_id INT UNSIGNED NOT NULL,
  item_id INT UNSIGNED NOT NULL,
  price_minor INT UNSIGNED,
  sold_out BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (branch_id, item_id),
  FOREIGN KEY (branch_id) REFERENCES food_branches (id),
  FOREIGN KEY (item_id) REFERENCES food_menu_items (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_item_variants (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  item_id INT UNSIGNED NOT NULL,
  name VARCHAR(100) NOT NULL,
  price_delta_minor INT UNSIGNED NOT NULL,
  FOREIGN KEY (item_id) REFERENCES food_menu_items (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_modifier_groups (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  restaurant_id INT UNSIGNED NOT NULL,
  name VARCHAR(100) NOT NULL,
  min_choices TINYINT UNSIGNED NOT NULL DEFAULT 0,
  max_choices TINYINT UNSIGNED NOT NULL DEFAULT 1,
  CHECK (min_choices <= max_choices),
  FOREIGN KEY (restaurant_id) REFERENCES food_restaurants (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_modifier_options (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  group_id INT UNSIGNED NOT NULL,
  name VARCHAR(100) NOT NULL,
  price_delta_minor INT UNSIGNED NOT NULL,
  FOREIGN KEY (group_id) REFERENCES food_modifier_groups (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_item_modifier_groups (
  item_id INT UNSIGNED NOT NULL,
  group_id INT UNSIGNED NOT NULL,
  PRIMARY KEY (item_id, group_id),
  FOREIGN KEY (item_id) REFERENCES food_menu_items (id),
  FOREIGN KEY (group_id) REFERENCES food_modifier_groups (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_promotions (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  branch_id INT UNSIGNED NOT NULL,
  name VARCHAR(160) NOT NULL,
  percent_off TINYINT UNSIGNED NOT NULL,
  cap_minor INT UNSIGNED NOT NULL,
  min_basket_minor INT UNSIGNED NOT NULL DEFAULT 0,
  budget_minor INT UNSIGNED NOT NULL,
  reserved_minor INT UNSIGNED NOT NULL DEFAULT 0,
  usage_per_customer INT UNSIGNED NOT NULL DEFAULT 1,
  funding ENUM('merchant','platform') NOT NULL,
  fulfillment_type ENUM('delivery','pickup') NULL,
  starts_at DATETIME NOT NULL,
  ends_at DATETIME NOT NULL,
  active BOOLEAN NOT NULL DEFAULT FALSE,
  CHECK (percent_off BETWEEN 1 AND 100 AND starts_at < ends_at),
  INDEX (branch_id, active, starts_at),
  FOREIGN KEY (branch_id) REFERENCES food_branches (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_checkout_quotes (
  id CHAR(36) PRIMARY KEY,
  customer_id INT NOT NULL,
  payload JSON NOT NULL,
  pricing JSON NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  consumed_at DATETIME(3),
  INDEX (expires_at),
  FOREIGN KEY (customer_id) REFERENCES users (User_ID_Pk)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_orders (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  customer_id INT NOT NULL,
  branch_id INT UNSIGNED NOT NULL,
  fulfillment_type ENUM('delivery','pickup') NOT NULL,
  status ENUM('awaiting_restaurant','preparing','ready','picked_up','delivered','collected','rejected','expired','cancelled') NOT NULL DEFAULT 'awaiting_restaurant',
  customer_notes VARCHAR(500) NOT NULL DEFAULT '',
  delivery_address VARCHAR(500),
  delivery_latitude DECIMAL(9,6),
  delivery_longitude DECIMAL(9,6),
  zone_id INT UNSIGNED,
  route_metres INT UNSIGNED,
  route_seconds INT UNSIGNED,
  ready_at DATETIME(3),
  response_by DATETIME(3) NOT NULL,
  handoff_code CHAR(6) NOT NULL,
  subtotal_minor INT UNSIGNED NOT NULL,
  discount_minor INT UNSIGNED NOT NULL,
  delivery_fee_minor INT UNSIGNED NOT NULL,
  total_minor INT UNSIGNED NOT NULL,
  idempotency_key CHAR(36) NOT NULL,
  quote_id CHAR(36) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE (customer_id, idempotency_key),
  UNIQUE (quote_id),
  INDEX (branch_id, status, created_at),
  INDEX (status, response_by),
  INDEX (customer_id, id),
  FOREIGN KEY (customer_id) REFERENCES users (User_ID_Pk),
  FOREIGN KEY (branch_id) REFERENCES food_branches (id),
  FOREIGN KEY (zone_id) REFERENCES food_service_zones (id),
  FOREIGN KEY (quote_id) REFERENCES food_checkout_quotes (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_order_items (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id INT UNSIGNED NOT NULL,
  item_id INT UNSIGNED NOT NULL,
  name VARCHAR(160) NOT NULL,
  quantity TINYINT UNSIGNED NOT NULL,
  base_price_minor INT UNSIGNED NOT NULL,
  unit_price_minor INT UNSIGNED NOT NULL,
  FOREIGN KEY (order_id) REFERENCES food_orders (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_order_item_options (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_item_id INT UNSIGNED NOT NULL,
  option_type ENUM('variant','modifier') NOT NULL,
  name VARCHAR(100) NOT NULL,
  price_delta_minor INT UNSIGNED NOT NULL,
  FOREIGN KEY (order_item_id) REFERENCES food_order_items (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_order_events (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id INT UNSIGNED NOT NULL,
  actor_user_id INT,
  event_type VARCHAR(40) NOT NULL,
  detail VARCHAR(500),
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX (order_id, id),
  FOREIGN KEY (order_id) REFERENCES food_orders (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_outbox_events (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id INT UNSIGNED NOT NULL,
  event_type VARCHAR(40) NOT NULL,
  available_at DATETIME(3) NOT NULL,
  processed_at DATETIME(3),
  UNIQUE (order_id, event_type),
  INDEX (processed_at, available_at, id),
  FOREIGN KEY (order_id) REFERENCES food_orders (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_promotion_redemptions (
  order_id INT UNSIGNED PRIMARY KEY,
  promotion_id INT UNSIGNED NOT NULL,
  customer_id INT NOT NULL,
  discount_minor INT UNSIGNED NOT NULL,
  funding ENUM('merchant','platform') NOT NULL,
  state ENUM('reserved','consumed','released') NOT NULL,
  INDEX (promotion_id, customer_id, state),
  FOREIGN KEY (order_id) REFERENCES food_orders (id),
  FOREIGN KEY (promotion_id) REFERENCES food_promotions (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_driver_profiles (
  driver_id INT PRIMARY KEY,
  opted_in BOOLEAN NOT NULL DEFAULT FALSE,
  active BOOLEAN NOT NULL DEFAULT FALSE,
  latitude DECIMAL(9,6),
  longitude DECIMAL(9,6),
  presence_at DATETIME(3),
  FOREIGN KEY (driver_id) REFERENCES drivers (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_driver_assignments (
  order_id INT UNSIGNED PRIMARY KEY,
  driver_id INT NOT NULL,
  pickup_code CHAR(6) NOT NULL,
  assigned_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX (driver_id),
  FOREIGN KEY (order_id) REFERENCES food_orders (id),
  FOREIGN KEY (driver_id) REFERENCES food_driver_profiles (driver_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_payments (
  order_id INT UNSIGNED PRIMARY KEY,
  method ENUM('cod','pay_at_pickup') NOT NULL,
  state ENUM('due','collected','void') NOT NULL DEFAULT 'due',
  amount_minor INT UNSIGNED NOT NULL,
  collected_at DATETIME(3),
  FOREIGN KEY (order_id) REFERENCES food_orders (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_ledger_entries (
  order_id INT UNSIGNED NOT NULL,
  entry_type ENUM('merchant_cash_collected','driver_cod_collected','customer_paid','item_gross','merchant_discount','platform_discount','delivery_fee') NOT NULL,
  amount_minor INT UNSIGNED NOT NULL,
  PRIMARY KEY (order_id, entry_type),
  FOREIGN KEY (order_id) REFERENCES food_orders (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_driver_offers (
  order_id INT UNSIGNED NOT NULL,
  driver_id INT NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  PRIMARY KEY (order_id, driver_id),
  INDEX (driver_id, expires_at),
  FOREIGN KEY (order_id) REFERENCES food_orders (id),
  FOREIGN KEY (driver_id) REFERENCES food_driver_profiles (driver_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE food_orders
  ADD COLUMN IF NOT EXISTS dispatch_deadline_at DATETIME(3) NULL;

CREATE TABLE IF NOT EXISTS food_branch_operations (
  branch_id INT UNSIGNED PRIMARY KEY,
  pause_delivery BOOLEAN NOT NULL DEFAULT FALSE,
  pause_pickup BOOLEAN NOT NULL DEFAULT FALSE,
  missed_order_pause BOOLEAN NOT NULL DEFAULT FALSE,
  checked_at DATETIME(3),
  FOREIGN KEY (branch_id) REFERENCES food_branches (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_order_cases (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id INT UNSIGNED NOT NULL,
  reason ENUM('restaurant_unresponsive','no_bike','pickup_no_show','cancel_request','item_unavailable',
    'wrong_pin','customer_unreachable','missing_pin','damaged_order','incomplete_order','payment_issue') NOT NULL,
  reporter_type ENUM('system','customer','merchant','driver') NOT NULL,
  reporter_id INT NOT NULL DEFAULT 0,
  note VARCHAR(500),
  status ENUM('open','resolved') NOT NULL DEFAULT 'open',
  resolution ENUM('handled','retry_dispatch','cancel_order','auto_closed'),
  resolution_note VARCHAR(500),
  resolved_by INT,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  resolved_at DATETIME(3),
  UNIQUE (order_id,reason,reporter_type,reporter_id),
  INDEX (status,created_at,id),
  FOREIGN KEY (order_id) REFERENCES food_orders (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS food_order_cost_decisions (
  order_id INT UNSIGNED PRIMARY KEY,
  case_id INT UNSIGNED NOT NULL,
  merchant_minor INT UNSIGNED NOT NULL,
  platform_minor INT UNSIGNED NOT NULL,
  recorded_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  FOREIGN KEY (order_id) REFERENCES food_orders (id),
  FOREIGN KEY (case_id) REFERENCES food_order_cases (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

UPDATE food_orders o
JOIN food_order_events e ON e.order_id=o.id AND e.event_type='ready'
SET o.dispatch_deadline_at=e.created_at+INTERVAL 120 SECOND
WHERE o.status='ready' AND o.fulfillment_type='delivery' AND o.dispatch_deadline_at IS NULL;

ALTER TABLE food_service_zones
  ADD COLUMN IF NOT EXISTS driver_payout_minor INT UNSIGNED NOT NULL DEFAULT 10000;
ALTER TABLE food_orders
  ADD COLUMN IF NOT EXISTS driver_payout_minor INT UNSIGNED NOT NULL DEFAULT 0;
ALTER TABLE food_driver_assignments
  ADD COLUMN IF NOT EXISTS arrived_at DATETIME(3) NULL,
  ADD COLUMN IF NOT EXISTS handoff_confirmed_at DATETIME(3) NULL;
ALTER TABLE food_driver_offers
  ADD COLUMN IF NOT EXISTS declined_at DATETIME(3) NULL;
ALTER TABLE food_ledger_entries MODIFY COLUMN entry_type
  ENUM('merchant_cash_collected','driver_cod_collected','customer_paid','item_gross','merchant_discount','platform_discount','delivery_fee','driver_payout_due') NOT NULL;

CREATE TABLE IF NOT EXISTS food_cash_reconciliations (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  order_id INT UNSIGNED NOT NULL,
  request_key CHAR(36) NOT NULL,
  expected_minor INT UNSIGNED NOT NULL,
  counted_minor INT UNSIGNED NOT NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  recorded_by INT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE (order_id,request_key),
  INDEX (order_id,id),
  FOREIGN KEY (order_id) REFERENCES food_orders (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

ALTER TABLE food_driver_profiles
  ADD COLUMN IF NOT EXISTS approval_changed_by INT NULL,
  ADD COLUMN IF NOT EXISTS approval_changed_at DATETIME(3) NULL;
