const crypto = require("node:crypto");
const fail = (status, code, message) =>
  Object.assign(new Error(message), { status, code });
const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
const DAYS90 = 90 * 86400000;
function createMobileRefreshSessions({
  pool,
  issueSession,
  now = Date.now,
  secret = () => process.env.JWT_SECRET,
}) {
  function key() {
    if (!secret())
      throw fail(
        503,
        "AUTH_UNAVAILABLE",
        "Sign-in is temporarily unavailable."
      );
    return crypto
      .createHash("sha256")
      .update("goride:refresh-response:" + secret())
      .digest();
  }
  function seal(value) {
    const iv = crypto.randomBytes(12),
      cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
    const bytes = Buffer.concat([
      cipher.update(JSON.stringify(value), "utf8"),
      cipher.final(),
    ]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
  }
  function open(value) {
    const b = Buffer.from(value, "base64"),
      decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        key(),
        b.subarray(0, 12)
      );
    decipher.setAuthTag(b.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([
        decipher.update(b.subarray(28)),
        decipher.final(),
      ]).toString()
    );
  }
  const validToken = (token) =>
    typeof token === "string" && /^[a-f0-9]{64}$/.test(token);
  return {
    async create(userId, mode) {
      key();
      const token = crypto.randomBytes(32).toString("hex"),
        expires = now() + DAYS90;
      await pool.query(
        "INSERT INTO mobile_refresh_sessions (id,user_id,active_mode,token_hash,expires_at_ms,created_at_ms) VALUES (?,?,?,?,?,?)",
        [crypto.randomUUID(), userId, mode, hash(token), expires, now()]
      );
      return { refresh_token: token, refresh_expires_at_ms: expires };
    },
    async refresh(token, requestedMode) {
      if (
        requestedMode != null &&
        !["rider", "driver", "city_to_city_driver"].includes(requestedMode)
      )
        throw fail(400, "MODE_INVALID", "Invalid session mode.");
      if (!validToken(token))
        throw fail(401, "REFRESH_INVALID", "Please sign in again.");
      const digest = hash(token),
        c = await pool.getConnection();
      let transaction = false;
      try {
        await c.beginTransaction();
        transaction = true;
        const [[row]] = await c.query(
          "SELECT * FROM mobile_refresh_sessions WHERE token_hash=? OR previous_token_hash=? LIMIT 1 FOR UPDATE",
          [digest, digest]
        );
        if (
          !row ||
          row.revoked_at_ms != null ||
          Number(row.expires_at_ms) <= now()
        )
          throw fail(401, "REFRESH_INVALID", "Please sign in again.");
        if (row.token_hash !== digest) {
          if (
            Number(row.previous_valid_until_ms) <= now() ||
            !row.rotation_response
          )
            throw fail(401, "REFRESH_INVALID", "Please sign in again.");
          // A lost response can safely retry the previous token for one minute.
          // Check the personal account again before returning the encrypted response.
          const session = await issueSession(row.user_id, requestedMode || row.active_mode);
          const result = open(row.rotation_response);
          // A mode switch can finish while the original refresh response is in flight.
          // Keep the rotated refresh credential, but issue the requested mode's JWT.
          const mode = session.active_mode || requestedMode || row.active_mode;
          if (mode !== row.active_mode) {
            result.token = session.token;
            await c.query('UPDATE mobile_refresh_sessions SET active_mode=?,rotation_response=? WHERE id=?', [mode, seal(result), row.id]);
          }
          await c.commit();
          transaction = false;
          return result;
        }
        const session = await issueSession(
          row.user_id,
          requestedMode || row.active_mode
        );
        const next = crypto.randomBytes(32).toString("hex"),
          expires = now() + DAYS90;
        const result = {
          token: session.token,
          refresh_token: next,
          refresh_expires_at_ms: expires,
        };
        await c.query(
          "UPDATE mobile_refresh_sessions SET token_hash=?,previous_token_hash=?,previous_valid_until_ms=?,rotation_response=?,expires_at_ms=?,active_mode=? WHERE id=?",
          [
            hash(next),
            digest,
            now() + 60000,
            seal(result),
            expires,
            session.active_mode || requestedMode || row.active_mode,
            row.id,
          ]
        );
        await c.commit();
        transaction = false;
        return result;
      } catch (error) {
        if (transaction) await c.rollback().catch(() => {});
        throw error;
      } finally {
        c.release();
      }
    },
    async revoke(token) {
      if (!validToken(token)) return;
      await pool.query(
        "UPDATE mobile_refresh_sessions SET revoked_at_ms=? WHERE token_hash=? OR previous_token_hash=?",
        [now(), hash(token), hash(token)]
      );
    },
  };
}
module.exports = { createMobileRefreshSessions };
