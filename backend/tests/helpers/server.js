/**
 * Starts the real Express app on a free port against the in memory fake.
 * Made up people only. Nothing here can reach AWS.
 *
 * node --test runs each test file in its own process, so each file gets its
 * own app, table, and rate limit counters.
 */
const crypto = require("node:crypto");
const { createFake } = require("./fake-dynamo");

// A dead endpoint and fake keys, in case the fake is ever bypassed.
Object.assign(process.env, {
  JWT_SECRET: crypto.randomBytes(32).toString("hex"),
  DYNAMODB_TABLE_NAME: "test-table",
  AWS_REGION: "us-east-1",
  AWS_ENDPOINT_URL: "http://127.0.0.1:1",
  AWS_ACCESS_KEY_ID: "fake",
  AWS_SECRET_ACCESS_KEY: "fake",
});
delete process.env.AWS_PROFILE;
delete process.env.AWS_SESSION_TOKEN;
delete process.env.CLIENT_ORIGIN;

const replaceModule = (request, exports) => {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

/**
 * @param {{ rateLimits?: boolean, clientOrigin?: string }} options - limits are
 *   off unless a test asks, because most files need more than 20 auth calls.
 *   clientOrigin sets the CORS allow list, which the app reads once at load.
 */
async function startServer({ rateLimits = false, clientOrigin } = {}) {
  if (clientOrigin) process.env.CLIENT_ORIGIN = clientOrigin;
  const fake = createFake();
  replaceModule("../../config/dynamo", { ddb: fake.ddb, TABLE_NAME: "test-table" });
  if (!rateLimits) {
    replaceModule("express-rate-limit", () => (_req, _res, next) => next());
  }

  // The error handler logs each failed request. Keep the test output readable;
  // a test that cares mocks console itself.
  console.error = () => {};

  const app = require("../../app");
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`;

  async function call(method, path, { token, body, raw, headers = {} } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        ...((body || raw) && { "Content-Type": "application/json" }),
        ...(token && { Authorization: `Bearer ${token}` }),
        ...headers,
      },
      body: raw ?? (body && JSON.stringify(body)),
    });
    const text = await response.text();
    // A CORS preflight answers with no body.
    return { status: response.status, headers: response.headers, text, body: text ? JSON.parse(text) : null };
  }

  let people = 0;
  async function register(overrides = {}) {
    people += 1;
    const account = {
      name: `Made Up ${people}`,
      email: `person${people}@example.test`,
      password: "made-up-pass-1",
      ...overrides,
    };
    const { status, body } = await call("POST", "/auth/register", { body: account });
    if (status !== 201) throw new Error(`register returned ${status}`);
    return { ...account, token: body.token, id: body.user._id, user: body.user };
  }

  return { call, register, items: fake.items, hooks: fake.hooks, close: () => server.close() };
}

module.exports = { startServer };
