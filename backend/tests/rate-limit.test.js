const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer } = require("./helpers/server");

let api;
test.before(async () => (api = await startServer({ rateLimits: true })));
test.after(() => api.close());

// The limits count per address in one process. On Lambda each warm instance
// counts on its own, which this can't show.

test("the 21st auth request in the window is refused", async () => {
  const body = { email: "nobody@example.test", password: "made-up-pass-1" };
  for (let i = 1; i <= 20; i += 1) {
    assert.equal((await api.call("POST", "/auth/login", { body })).status, 401, `request ${i}`);
  }
  assert.equal((await api.call("POST", "/auth/login", { body })).status, 429);
  assert.equal((await api.call("POST", "/auth/register", { body })).status, 429);
});

test("the 101st request to user data in the window is refused", async () => {
  for (let i = 1; i <= 100; i += 1) {
    assert.equal((await api.call("GET", "/users/me")).status, 401, `request ${i}`);
  }
  assert.equal((await api.call("GET", "/users/me")).status, 429);
});
