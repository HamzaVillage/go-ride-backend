const test = require("node:test"),
  assert = require("node:assert/strict");
const {
  createMobileRefreshSessions,
} = require("../services/mobileRefreshSessions");
function fixture() {
  let row = null,
    clock = 1000;
  const state = { commits: 0, rollbacks: 0, releases: 0 };
  async function query(sql, args) {
    if (sql.startsWith("INSERT")) {
      row = {
        id: args[0],
        user_id: args[1],
        active_mode: args[2],
        token_hash: args[3],
        expires_at_ms: args[4],
      };
      return [{}];
    }
    if (sql.startsWith("SELECT"))
      return [
        [
          row && [row.token_hash, row.previous_token_hash].includes(args[0])
            ? row
            : null,
        ].filter(Boolean),
      ];
    if (sql.startsWith("UPDATE") && sql.includes("SET token_hash")) {
      Object.assign(row, {
        token_hash: args[0],
        previous_token_hash: args[1],
        previous_valid_until_ms: args[2],
        rotation_response: args[3],
        expires_at_ms: args[4],
        active_mode: args[5],
      });
      return [{}];
    }
    if (sql.includes("SET active_mode")) {row.active_mode=args[0];row.rotation_response=args[1];return [{}];}
    if (sql.includes("SET revoked_at_ms")) {
      if (row && [row.token_hash, row.previous_token_hash].includes(args[1]))
        row.revoked_at_ms = args[0];
      return [{}];
    }
    throw Error(sql);
  }
  const conn = {
    query,
    async beginTransaction() {},
    async commit() {
      state.commits++;
    },
    async rollback() {
      state.rollbacks++;
    },
    release() {
      state.releases++;
    },
  };
  let issue = async (id, mode) => ({
    token: "signed-" + id + "-" + mode,
    active_mode: mode,
  });
  const service = createMobileRefreshSessions({
    pool: { query, getConnection: async () => conn },
    issueSession: (...args) => issue(...args),
    now: () => clock,
    secret: () => "test-only-stable-secret",
  });
  return {
    service,
    state,
    row: () => row,
    advance: (n) => (clock += n),
    issue: (fn) => (issue = fn),
  };
}
test("refresh stores hashes, rotates tokens and safely repeats a lost response", async () => {
  const f = fixture(),
    initial = await f.service.create(42, "driver");
  assert.notEqual(f.row().token_hash, initial.refresh_token);
  const rotated = await f.service.refresh(initial.refresh_token);
  assert.notEqual(rotated.refresh_token, initial.refresh_token);
  assert.equal(rotated.token, "signed-42-driver");
  assert.ok(!f.row().rotation_response.includes(rotated.refresh_token));
  assert.deepEqual(await f.service.refresh(initial.refresh_token), rotated);
  assert.equal(f.state.commits, 2);
  assert.equal(f.state.releases, 2);
  f.advance(61000);
  await assert.rejects(f.service.refresh(initial.refresh_token), {
    status: 401,
    code: "REFRESH_INVALID",
  });
  assert.equal(f.state.rollbacks, 1);
});
test("explicit logout revokes both current and previous rotation tokens", async () => {
  const f = fixture(),
    initial = await f.service.create(42, "rider"),
    next = await f.service.refresh(initial.refresh_token);
  await f.service.revoke(initial.refresh_token);
  await assert.rejects(f.service.refresh(next.refresh_token), {
    code: "REFRESH_INVALID",
  });
});
test("expiry and malformed credentials are definitive authentication failures", async () => {
  const f = fixture(),
    initial = await f.service.create(42, "rider");
  f.advance(91 * 86400000);
  await assert.rejects(f.service.refresh(initial.refresh_token), {
    code: "REFRESH_INVALID",
  });
  await assert.rejects(f.service.refresh("bad"), { status: 401 });
});
test("mode changes are authorized through account session validation", async () => {
  const f = fixture(),
    initial = await f.service.create(42, "rider");
  const next = await f.service.refresh(initial.refresh_token, "driver");
  assert.equal(next.token, "signed-42-driver");
  assert.equal(f.row().active_mode, "driver");
  await assert.rejects(f.service.refresh(next.refresh_token, "admin"), {
    status: 400,
  });
});
test("account/database failures roll back and keep the current token usable", async () => {
  const f = fixture(),
    initial = await f.service.create(42, "rider"),
    digest = f.row().token_hash;
  f.issue(async () => {
    throw Object.assign(Error("Database down"), { code: "ECONNRESET" });
  });
  await assert.rejects(f.service.refresh(initial.refresh_token), {
    code: "ECONNRESET",
  });
  assert.equal(f.row().token_hash, digest);
  assert.equal(f.state.rollbacks, 1);
  assert.equal(f.state.releases, 1);
});
test("missing signing key is service unavailable rather than invalid credentials", async () => {
  const s = createMobileRefreshSessions({
    pool: {},
    issueSession: async () => {},
    secret: () => undefined,
  });
  await assert.rejects(s.create(1, "rider"), {
    status: 503,
    code: "AUTH_UNAVAILABLE",
  });
});

test('mode switch during lost refresh response preserves the rotated credential and correct JWT role',async()=>{
 const f=fixture(),initial=await f.service.create(42,'driver');
 const first=await f.service.refresh(initial.refresh_token,'driver');
 const switched=await f.service.refresh(initial.refresh_token,'rider');
 assert.equal(switched.refresh_token,first.refresh_token);assert.equal(switched.token,'signed-42-rider');assert.equal(f.row().active_mode,'rider');
 assert.deepEqual(await f.service.refresh(initial.refresh_token,'rider'),switched);
});
