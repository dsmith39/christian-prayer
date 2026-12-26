const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage } = require("./helpers/browser");

const KEY = "faithrequest-auth-v1";
const USER = { _id: "made-up-id", name: "Made Up", email: "person@example.test" };
const reply = (status, body) => async () => ({
  ok: status < 300,
  status,
  json: async () => body,
});

function session(options) {
  const page = loadPage(["session.js"], options);
  return { ...page, Session: page.run("Session") };
}
/** vm objects come from another realm, so compare them as plain data. */
const plain = (value) => JSON.parse(JSON.stringify(value));

test("escapeHtml leaves nothing that can open a tag or close an attribute", () => {
  const { Session } = session();
  assert.equal(
    Session.escapeHtml(`<img src=x onerror="a('&')">`),
    "&lt;img src=x onerror=&quot;a(&#39;&amp;&#39;)&quot;&gt;"
  );
});

test("logging out removes the token and the user, and keeps only the chosen list", () => {
  const { Session, context } = session();
  Session.saveSession({ selectedListId: "list-1", token: "made-up-token", user: USER });
  Session.clearStoredSession();
  assert.deepEqual(plain(Session.readStoredState()), {
    selectedListId: "list-1",
    auth: { token: null, user: null },
  });
  assert.ok(!context.localStorage.dump().includes(USER.email));
  Session.removeStoredSession();
  assert.equal(context.localStorage.getItem(KEY), null);
});

test("a damaged stored session reads as signed out and is thrown away", () => {
  const { Session, context } = session();
  context.localStorage.setItem(KEY, "{not json");
  assert.equal(Session.readStoredState().auth.token, null);
  assert.equal(context.localStorage.getItem(KEY), null);
});

test("the token goes in the header, and is left out when asked", async () => {
  const sent = [];
  const fetch = async (url, options) => {
    sent.push(options.headers.Authorization);
    return reply(200, {})();
  };
  const { Session } = session({ fetch });
  Session.saveSession({ token: "made-up-token", user: USER });
  await Session.apiRequest("/auth/me");
  await Session.apiRequest("/auth/login", { method: "POST", body: {}, token: null });
  assert.deepEqual(sent, ["Bearer made-up-token", undefined]);
});

test("a refused request carries its status, and only a 401 reports unauthorized", async () => {
  for (const [status, expected] of [[401, 1], [429, 0], [500, 0]]) {
    const { Session } = session({ fetch: reply(status, { message: "made up refusal" }) });
    let unauthorized = 0;
    await assert.rejects(
      Session.apiRequest("/auth/me", { onUnauthorized: () => (unauthorized += 1) }),
      { status, message: "made up refusal" }
    );
    assert.equal(unauthorized, expected, String(status));
  }
});
