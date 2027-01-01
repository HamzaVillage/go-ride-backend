async function invalidateOrder(db, orderId, type = 'changed') {
  await db.execute(`INSERT INTO food_outbox_events (order_id,event_type,available_at)
    VALUES (?,?,UTC_TIMESTAMP(3))
    ON DUPLICATE KEY UPDATE processed_at=NULL,available_at=VALUES(available_at)`, [orderId, type]);
}

module.exports = { invalidateOrder };
