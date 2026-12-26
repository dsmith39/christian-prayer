const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer } = require("./helpers/server");

let api;
test.before(async () => (api = await startServer()));
test.after(() => api.close());

const SECRET = "a made up private request";

async function personWithPrayer() {
  const person = await api.register();
  const send = (method, path, body) => api.call(method, path, { token: person.token, body });
  const list = (await send("POST", "/users/lists", { name: "Made up list" })).body.user.prayerLists.at(-1);
  const reply = await send("POST", `/users/lists/${list._id}/prayers`, { title: SECRET });
  const prayer = reply.body.user.prayerLists.at(-1).prayers[0];
  return { person, send, route: `/users/lists/${list._id}`, prayerRoute: `/users/lists/${list._id}/prayers/${prayer._id}` };
}

const stored = (id) => api.items.get(`USER#${id}|PROFILE`);

test("one account can't read or change another's lists or prayers", async () => {
  const owner = await personWithPrayer();
  const other = await personWithPrayer();
  const before = JSON.stringify(stored(owner.person.id));
  const tries = [
    ["PATCH", owner.route, { name: "taken" }],
    ["DELETE", owner.route],
    ["POST", `${owner.route}/prayers`, { title: "planted" }],
    ["PATCH", owner.prayerRoute, { title: "taken" }],
    ["DELETE", owner.prayerRoute],
  ];
  for (const [method, path, body] of tries) {
    assert.equal((await other.send(method, path, body)).status, 404, `${method} ${path}`);
  }
  assert.equal(JSON.stringify(stored(owner.person.id)), before);
  const mine = await other.send("GET", "/users/me");
  assert.equal(mine.body.user._id, other.person.id);
});

test("delete account removes the profile, the prayers, and the email lock", async () => {
  const { person, send } = await personWithPrayer();
  const bystander = await personWithPrayer();
  assert.equal((await send("DELETE", "/users/me")).status, 200);
  assert.equal(stored(person.id), undefined);
  assert.equal(api.items.get(`EMAIL#${person.email}|PROFILE`), undefined);
  assert.ok(stored(bystander.person.id));
  assert.equal((await send("GET", "/users/me")).status, 404);
  assert.equal((await send("DELETE", "/users/me")).status, 404);
  const login = await api.call("POST", "/auth/login", { body: { email: person.email, password: person.password } });
  assert.equal(login.status, 401);
  await api.register({ email: person.email });
});

test("a save that lands during account deletion doesn't bring the profile back", async () => {
  const { person, send, route, prayerRoute } = await personWithPrayer();
  const saves = [
    ["POST", "/users/lists", { name: "late" }],
    ["POST", `${route}/prayers`, { title: SECRET }],
    ["PATCH", prayerRoute, { answered: true }],
    ["DELETE", prayerRoute],
    ["DELETE", route],
  ];
  const profile = structuredClone(stored(person.id));
  for (const [method, path, body] of saves) {
    api.items.set(`USER#${person.id}|PROFILE`, structuredClone(profile));
    // The account goes away after the route has read it and before it saves.
    api.hooks.beforeUpdate = () => api.items.delete(`USER#${person.id}|PROFILE`);
    const reply = await send(method, path, body);
    api.hooks.beforeUpdate = undefined;
    assert.equal(reply.status, 404, `${method} ${path}`);
    assert.equal(stored(person.id), undefined, `${method} ${path}`);
  }
});

test("errors don't log or return what was typed, or the AWS error text", async (t) => {
  const logged = [];
  for (const level of ["error", "warn", "log", "info"]) {
    t.mock.method(console, level, (...args) => logged.push(args.map((a) => JSON.stringify(a) ?? String(a)).join(" ")));
  }
  const { send, route } = await personWithPrayer();

  const malformed = await api.call("POST", "/auth/login", { raw: `{"title":"${SECRET}` });
  assert.equal(malformed.status, 400);

  api.hooks.beforeUpdate = () => {
    throw new Error("arn:aws:iam::000000000000:role/made-up is not authorized on test-table");
  };
  const failed = await send("POST", `${route}/prayers`, { title: SECRET });
  api.hooks.beforeUpdate = undefined;
  assert.equal(failed.status, 500);

  assert.ok(logged.length >= 2, "the handler should still log that a request failed");
  const everything = [...logged, malformed.text, failed.text].join("\n");
  assert.ok(!everything.includes("made up private request"));
  assert.ok(!everything.includes("arn:aws"));
});
