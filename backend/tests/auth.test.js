const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer } = require("./helpers/server");
const jwt = require("jsonwebtoken");

let api;
test.before(async () => (api = await startServer()));
test.after(() => api.close());

const login = (email, password) => api.call("POST", "/auth/login", { body: { email, password } });

test("register creates a profile, an email lock, and a hashed password", async () => {
  const person = await api.register();
  const profile = api.items.get(`USER#${person.id}|PROFILE`);
  assert.equal(api.items.get(`EMAIL#${person.email}|PROFILE`).userId, person.id);
  assert.match(profile.passwordHash, /^\$2[aby]\$12\$/);
  assert.ok(!JSON.stringify(profile).includes(person.password));
});

test("register, login, and both profile routes never return the password hash", async () => {
  const person = await api.register();
  const replies = [
    await login(person.email, person.password),
    await api.call("GET", "/auth/me", { token: person.token }),
    await api.call("GET", "/users/me", { token: person.token }),
  ];
  for (const reply of replies) {
    assert.equal(reply.status, 200);
    assert.ok(!reply.text.includes("passwordHash"));
  }
  assert.ok(!JSON.stringify(person.user).includes("passwordHash"));
});

test("register refuses missing fields, long names, and short passwords", async () => {
  const bad = [
    { email: "a@example.test", password: "made-up-pass-1" },
    { name: "A", password: "made-up-pass-1" },
    { name: "A", email: "a@example.test" },
    { name: "n".repeat(81), email: "a@example.test", password: "made-up-pass-1" },
    { name: "A", email: `${"a".repeat(250)}@example.test`, password: "made-up-pass-1" },
    { name: "A", email: "a@example.test", password: "1234567" },
  ];
  const before = api.items.size;
  for (const body of bad) {
    assert.equal((await api.call("POST", "/auth/register", { body })).status, 400);
  }
  assert.equal(api.items.size, before);
});

test("an email can be registered once, whatever its case", async () => {
  const person = await api.register({ email: "once@example.test" });
  const again = await api.call("POST", "/auth/register", {
    body: { name: "Other", email: "  ONCE@Example.Test ", password: "another-pass-1" },
  });
  assert.equal(again.status, 409);
  assert.equal(api.items.get("EMAIL#once@example.test|PROFILE").userId, person.id);
});

test("two registrations at the same moment make one account", async () => {
  const body = { name: "Racer", email: "race@example.test", password: "made-up-pass-1" };
  const replies = await Promise.all([1, 2].map(() => api.call("POST", "/auth/register", { body })));
  assert.deepEqual(replies.map((r) => r.status).sort(), [201, 409]);
  const owners = [...api.items.values()].filter((item) => item.name === "Racer");
  assert.equal(owners.length, 1);
});

test("login works with the right password only, and doesn't say which part was wrong", async () => {
  const person = await api.register();
  assert.equal((await login(person.email.toUpperCase(), person.password)).status, 200);
  const wrong = await login(person.email, "not-the-password");
  const unknown = await login("nobody@example.test", person.password);
  assert.equal(wrong.status, 401);
  assert.deepEqual([unknown.status, unknown.body], [wrong.status, wrong.body]);
});

test("a new token lasts seven days", async () => {
  const { token } = await api.register();
  const { iat, exp } = jwt.decode(token);
  assert.equal(exp - iat, 7 * 24 * 60 * 60);
});

test("every private route refuses a missing, forged, or expired token", async () => {
  const person = await api.register();
  const claims = { userId: person.id, email: person.email };
  const unsigned = [{ alg: "none", typ: "JWT" }, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
  const tokens = {
    missing: undefined,
    garbage: "not-a-token",
    "wrong secret": jwt.sign(claims, "some-other-secret"),
    unsigned: `${unsigned}.`,
    expired: jwt.sign({ ...claims, exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET),
  };
  const routes = [
    ["GET", "/auth/me"],
    ["GET", "/users/me"],
    ["POST", "/users/lists"],
    ["PATCH", "/users/lists/some-list"],
    ["DELETE", "/users/lists/some-list"],
    ["POST", "/users/lists/some-list/prayers"],
    ["POST", "/users/prayers"],
    ["PATCH", "/users/lists/some-list/prayers/some-prayer"],
    ["DELETE", "/users/lists/some-list/prayers/some-prayer"],
    ["DELETE", "/users/me"],
  ];
  const before = JSON.stringify([...api.items]);
  for (const [label, token] of Object.entries(tokens)) {
    for (const [method, path] of routes) {
      const body = method === "GET" || method === "DELETE" ? undefined : { name: "x", title: "x" };
      const reply = await api.call(method, path, { token, body });
      assert.equal(reply.status, 401, `${label} token on ${method} ${path}`);
    }
  }
  assert.equal(JSON.stringify([...api.items]), before);
});
