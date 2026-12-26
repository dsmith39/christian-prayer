const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer } = require("./helpers/server");

let api;
test.before(async () => (api = await startServer()));
test.after(() => api.close());

/** A signed in person with one list of their own. */
async function setup() {
  const person = await api.register();
  const made = await api.call("POST", "/users/lists", {
    token: person.token,
    body: { name: "Made up list", description: "for tests" },
  });
  assert.equal(made.status, 201);
  const list = made.body.user.prayerLists.at(-1);
  const send = (method, path, body) => api.call(method, path, { token: person.token, body });
  const saved = async () => (await send("GET", "/users/me")).body.user.prayerLists;
  return { person, list, send, saved, route: `/users/lists/${list._id}` };
}

test("a list can be made, renamed, described, and deleted", async () => {
  const { list, send, saved, route } = await setup();
  assert.equal((await send("PATCH", route, { name: "Renamed" })).status, 200);
  let found = (await saved()).find((item) => item._id === list._id);
  assert.deepEqual([found.name, found.description], ["Renamed", "for tests"]);
  await send("PATCH", route, { description: "" });
  found = (await saved()).find((item) => item._id === list._id);
  assert.deepEqual([found.name, found.description], ["Renamed", ""]);
  assert.equal((await send("DELETE", route)).status, 200);
  assert.ok(!(await saved()).some((item) => item._id === list._id));
});

test("a prayer can be added, edited, marked answered and active, and deleted", async () => {
  const { list, send, saved, route } = await setup();
  const added = await send("POST", `${route}/prayers`, {
    title: "  A made up request  ",
    notes: "made up note",
    priority: "urgent",
    alertEnabled: true,
    alertTime: "07:30",
  });
  assert.equal(added.status, 201);
  const prayers = async () => (await saved()).find((item) => item._id === list._id).prayers;
  const [first] = await prayers();
  assert.deepEqual(
    { ...first, _id: undefined },
    {
      _id: undefined,
      title: "A made up request",
      notes: "made up note",
      priority: "urgent",
      answered: false,
      alertEnabled: true,
      alertTime: "07:30",
    }
  );

  const one = `${route}/prayers/${first._id}`;
  await send("PATCH", one, { answered: true });
  assert.equal((await prayers())[0].answered, true);
  await send("PATCH", one, { answered: false, title: "Edited" });
  assert.deepEqual([(await prayers())[0].answered, (await prayers())[0].title], [false, "Edited"]);
  assert.equal((await send("DELETE", one)).status, 200);
  assert.deepEqual(await prayers(), []);
});

test("unknown priority becomes normal, and a time is kept only when well formed and on", async () => {
  const { send, route } = await setup();
  const add = async (extra) => {
    const reply = await send("POST", `${route}/prayers`, { title: "t", ...extra });
    return reply.body.user.prayerLists.at(-1).prayers.at(-1);
  };
  assert.equal((await add({ priority: "shouting" })).priority, "normal");
  assert.equal((await add({ alertEnabled: true, alertTime: "7pm" })).alertTime, null);
  assert.equal((await add({ alertEnabled: false, alertTime: "07:30" })).alertTime, null);
});

test("empty and over long text is refused and nothing is saved", async () => {
  const { send, saved, route } = await setup();
  await send("POST", `${route}/prayers`, { title: "kept" });
  const [prayer] = (await saved()).at(-1).prayers;
  const before = JSON.stringify(await saved());
  const bad = [
    ["POST", "/users/lists", { name: "" }],
    ["POST", "/users/lists", { name: "n".repeat(41) }],
    ["POST", "/users/lists", { name: "n", description: "d".repeat(91) }],
    ["PATCH", route, { name: "n".repeat(41) }],
    ["PATCH", route, { description: "d".repeat(91) }],
    ["POST", `${route}/prayers`, { title: "   " }],
    ["POST", `${route}/prayers`, { title: "t".repeat(81) }],
    ["POST", `${route}/prayers`, { title: "t", notes: "n".repeat(241) }],
    ["POST", "/users/prayers", { title: "t".repeat(81) }],
    ["PATCH", `${route}/prayers/${prayer._id}`, { title: "" }],
    ["PATCH", `${route}/prayers/${prayer._id}`, { title: "t".repeat(81) }],
    ["PATCH", `${route}/prayers/${prayer._id}`, { notes: "n".repeat(241) }],
  ];
  for (const [method, path, body] of bad) {
    assert.equal((await send(method, path, body)).status, 400, `${method} ${path}`);
  }
  assert.equal(JSON.stringify(await saved()), before);
});

test("the system list can't be renamed or deleted", async () => {
  const { person, send, saved } = await setup();
  // PR #9 gives the list this id. Set it here so the rule is tested either way.
  api.items.get(`USER#${person.id}|PROFILE`).prayerLists[0]._id = "uncategorized";
  assert.equal((await send("PATCH", "/users/lists/uncategorized", { name: "Renamed" })).status, 403);
  assert.equal((await send("DELETE", "/users/lists/uncategorized")).status, 403);
  assert.equal((await saved())[0].name, "Uncategorized");
});

test(
  "a new account can add to Uncategorized the way the dashboard does",
  { todo: "X028 P7: fails until PR #9 is merged. Remove this todo then." },
  async () => {
    const person = await api.register();
    const system = person.user.prayerLists[0];
    const reply = await api.call("POST", `/users/lists/${system._id}/prayers`, {
      token: person.token,
      body: { title: "first" },
    });
    assert.equal(reply.status, 201);
  }
);
