/**
 * The production entry point: an API Gateway HTTP API event through
 * serverless-http into Express, starting cold with only the secret's ARN.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createFake } = require("./helpers/fake-dynamo");

const replaceModule = (request, exports) => {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};

const secret = crypto.randomBytes(32).toString("hex");
const asked = [];
replaceModule("@aws-sdk/client-secrets-manager", {
  SecretsManagerClient: class {
    async send(command) {
      asked.push(command.input.SecretId);
      return { SecretString: secret };
    }
  },
  GetSecretValueCommand: class {
    constructor(input) {
      this.input = input;
    }
  },
});
const fake = createFake();
replaceModule("../config/dynamo", { ddb: fake.ddb, TABLE_NAME: "test-table" });
delete process.env.JWT_SECRET;
delete process.env.CLIENT_ORIGIN;
process.env.JWT_SECRET_ARN = "made-up-secret-arn";

const { handler } = require("../lambda");

async function invoke(method, path, { body, token } = {}) {
  const event = {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: "",
    headers: {
      host: "api.example.test",
      ...(body && { "content-type": "application/json" }),
      ...(token && { authorization: `Bearer ${token}` }),
    },
    requestContext: { http: { method, path, sourceIp: "192.0.2.1" } },
    body: body && JSON.stringify(body),
    isBase64Encoded: false,
  };
  const reply = await handler(event, {});
  return { status: reply.statusCode, body: JSON.parse(reply.body) };
}

test("register and a signed in request work through the Lambda handler", async () => {
  const made = await invoke("POST", "/api/auth/register", {
    body: { name: "Made Up", email: "lambda@example.test", password: "made-up-pass-1" },
  });
  assert.equal(made.status, 201);
  const me = await invoke("GET", "/api/users/me", { token: made.body.token });
  assert.equal(me.status, 200);
  assert.equal(me.body.user.email, "lambda@example.test");
  assert.equal((await invoke("GET", "/api/users/me")).status, 401);
  assert.deepEqual(asked, ["made-up-secret-arn"], "the secret is fetched once per cold start");
});
