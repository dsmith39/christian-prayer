/**
 * In memory stand in for the DynamoDB Document Client, covering only the
 * commands models/User.js sends. It honors the two condition expressions the
 * model relies on and throws on anything it doesn't know, so a changed query
 * fails loudly instead of passing by accident. It is not DynamoDB: it can't
 * show how the real service handles sizes, types, or eventual consistency.
 */
const keyOf = ({ pk, sk }) => `${pk}|${sk}`;
const named = (name) => Object.assign(new Error(name), { name });

function conditionHolds(expression, exists) {
  if (!expression) return true;
  if (expression === "attribute_exists(pk)") return exists;
  if (expression === "attribute_not_exists(pk)") return !exists;
  throw new Error(`fake-dynamo: unknown condition ${expression}`);
}

function createFake() {
  const items = new Map();
  // beforeUpdate lets a test put another request between a read and its save.
  const hooks = {};

  async function send(command) {
    const kind = command.constructor.name;
    const input = command.input;

    if (kind === "GetCommand") {
      const item = items.get(keyOf(input.Key));
      return { Item: item && structuredClone(item) };
    }

    if (kind === "UpdateCommand") {
      if (input.UpdateExpression !== "SET prayerLists = :prayerLists, updatedAt = :updatedAt") {
        throw new Error(`fake-dynamo: unknown update ${input.UpdateExpression}`);
      }
      if (hooks.beforeUpdate) await hooks.beforeUpdate(input);
      const key = keyOf(input.Key);
      if (!conditionHolds(input.ConditionExpression, items.has(key))) {
        throw named("ConditionalCheckFailedException");
      }
      // Like the real service, an update with no condition creates the item.
      const item = items.get(key) || { ...input.Key };
      item.prayerLists = structuredClone(input.ExpressionAttributeValues[":prayerLists"]);
      item.updatedAt = input.ExpressionAttributeValues[":updatedAt"];
      items.set(key, item);
      return {};
    }

    if (kind === "TransactWriteCommand") {
      // All conditions are checked before anything is written.
      for (const { Put } of input.TransactItems) {
        if (Put && !conditionHolds(Put.ConditionExpression, items.has(keyOf(Put.Item)))) {
          throw named("TransactionCanceledException");
        }
      }
      for (const { Put, Delete } of input.TransactItems) {
        if (Put) items.set(keyOf(Put.Item), structuredClone(Put.Item));
        else if (Delete) items.delete(keyOf(Delete.Key));
        else throw new Error("fake-dynamo: unknown transaction item");
      }
      return {};
    }

    throw new Error(`fake-dynamo: unknown command ${kind}`);
  }

  return { ddb: { send }, items, hooks };
}

module.exports = { createFake };
