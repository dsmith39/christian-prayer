const test = require("node:test");
const assert = require("node:assert/strict");
const { loadPage, settle } = require("./helpers/browser");

const attack = (field) => `"><img src=x onerror=${field}>`;
const FIELDS = ["listName", "listDescription", "title", "notes"];

const SIGNED_IN = {
  "faithrequest-auth-v1": JSON.stringify({
    selectedListId: "list-1",
    auth: { token: "made-up-token", user: { _id: "made-up-id", name: "Made Up", email: "person@example.test" } },
  }),
};

/** Opens the dashboard for a made up user whose every typed field is hostile. */
async function dashboard({ prayer = {}, Notification, fetch } = {}) {
  const user = {
    _id: "made-up-id",
    name: "Made Up",
    email: "person@example.test",
    prayerLists: [
      {
        _id: "list-1",
        name: attack("listName"),
        description: attack("listDescription"),
        prayers: [{ _id: "prayer-1", title: attack("title"), notes: attack("notes"), ...prayer }],
      },
    ],
  };
  const page = loadPage(["session.js", "icons.js", "app.js"], {
    stored: SIGNED_IN,
    Notification,
    fetch: fetch || (async () => ({ ok: true, status: 200, json: async () => ({ user }) })),
  });
  await settle();
  return page;
}

test("list and prayer text is escaped wherever the dashboard writes HTML", async () => {
  const { written } = await dashboard();
  const html = written.join("\n");
  assert.ok(!html.includes("<img"), "typed text reached the page as a tag");
  for (const field of FIELDS) {
    assert.ok(html.includes(`onerror=${field}&gt;`), `${field} should be on screen, escaped`);
  }
});

test("a failed load shows the server's message as text", async () => {
  const fetch = async () => ({ ok: false, status: 500, json: async () => ({ message: attack("error") }) });
  const { written } = await dashboard({ fetch });
  const html = written.join("\n");
  assert.ok(html.includes("onerror=error&gt;"), "the message should be on screen");
  assert.ok(!html.includes("<img"));
});

test("the system notification never carries what was typed", async () => {
  const shown = [];
  class Notification {
    constructor(title, options) {
      shown.push({ title, ...options });
    }
  }
  Notification.permission = "granted";
  const page = await dashboard({ Notification });
  page.run("triggerPrayerAlert(state.prayers[0])");

  assert.equal(shown.length, 1);
  assert.ok(!/onerror|img/.test(JSON.stringify(shown)), "typed text is in the notification");
  const toast = page.element("toastRegion").children.at(-1);
  assert.ok(toast, "the in app reminder should still show");
});
