const test = require("node:test");
const assert = require("node:assert/strict");
const { startServer } = require("./helpers/server");

const SITE = "https://site.example.test";
let api;
test.before(async () => (api = await startServer({ clientOrigin: SITE })));
test.after(() => api.close());

test("only the listed site is told it may read a reply", async () => {
  const allowed = async (origin, method = "GET") =>
    (await api.call(method, "/health", { headers: { Origin: origin } })).headers.get(
      "access-control-allow-origin"
    );
  assert.equal(await allowed(SITE), SITE);
  assert.equal(await allowed(SITE, "OPTIONS"), SITE);
  assert.equal(await allowed("https://other.example.test"), null);
  assert.equal(await allowed("https://other.example.test", "OPTIONS"), null);
});

test("a body over 1 MB is refused without being echoed or saved", async () => {
  const person = await api.register();
  const before = JSON.stringify([...api.items]);
  const reply = await api.call("POST", "/users/prayers", {
    token: person.token,
    body: { title: "made up", notes: "n".repeat(1024 * 1024) },
  });
  assert.equal(reply.status, 413);
  assert.deepEqual(reply.body, { message: "Request is too large." });
  assert.equal(JSON.stringify([...api.items]), before);
});

test("the quick add route saves to Uncategorized and nowhere else", async () => {
  const person = await api.register();
  await api.call("POST", "/users/lists", { token: person.token, body: { name: "Made up list" } });
  const reply = await api.call("POST", "/users/prayers", {
    token: person.token,
    body: { title: "quick", notes: "made up note" },
  });
  assert.equal(reply.status, 201);
  const [system, own] = api.items.get(`USER#${person.id}|PROFILE`).prayerLists;
  assert.deepEqual(system.prayers.map((p) => [p.title, p.notes, p.answered]), [["quick", "made up note", false]]);
  assert.deepEqual(own.prayers, []);
});
