const test = require("node:test"),
  assert = require("node:assert/strict"),
  jwt = require("jsonwebtoken");
const auth = require("../utils/authMiddleware");
const secret = process.env.JWT_SECRET;
test.after(() => {
  if (secret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = secret;
});
function verify(token) {
  let result = {};
  auth(
    { headers: token ? { authorization: "Bearer " + token } : {} },
    {
      status(code) {
        result.status = code;
        return this;
      },
      json(body) {
        result.body = body;
        return this;
      },
    },
    () => {
      result.next = true;
    }
  );
  return result;
}
test("stable signing key accepts existing token after middleware reload", () => {
  process.env.JWT_SECRET = "unit-test-stable-key";
  const token = jwt.sign(
    { userId: 42, role: "rider" },
    process.env.JWT_SECRET,
    { expiresIn: "30d" }
  );
  assert.equal(verify(token).next, true);
  delete require.cache[require.resolve("../utils/authMiddleware")];
  let called = false;
  require("../utils/authMiddleware")(
    { headers: { authorization: "Bearer " + token } },
    {},
    () => {
      called = true;
    }
  );
  assert.equal(called, true);
});
test("missing signing configuration produces 503 and never pretends token expired", () => {
  delete process.env.JWT_SECRET;
  assert.deepEqual(verify("existing").status, 503);
  assert.equal(verify("existing").body.code, "AUTH_UNAVAILABLE");
});
test("real expired token is distinguished from invalid token and application errors", () => {
  process.env.JWT_SECRET = "unit-test-stable-key";
  const expired = jwt.sign({ userId: 42 }, process.env.JWT_SECRET, {
    expiresIn: -1,
  });
  assert.equal(verify(expired).body.code, "TOKEN_EXPIRED");
  assert.equal(verify("bad").body.code, "TOKEN_INVALID");
  const valid = jwt.sign({ userId: 42 }, process.env.JWT_SECRET);
  assert.throws(
    () =>
      auth({ headers: { authorization: "Bearer " + valid } }, {}, () => {
        throw Error("Handler failed");
      }),
    /Handler failed/
  );
});
