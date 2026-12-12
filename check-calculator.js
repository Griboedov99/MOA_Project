import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import path from "node:path";

// Check the implementation independently before running the generated tests.
const moduleUrl = name => pathToFileURL(path.resolve(name)).href;
const { add, mul } = await import(moduleUrl("s1.js"));
assert.equal(add(2, 3), 5);
assert.equal(mul(-2, 3), -6);
for (const operation of [add, mul]) {
  assert.throws(() => operation("1", 2), TypeError, operation.name + " must reject a string");
  assert.throws(() => operation(1, false), TypeError, operation.name + " must reject a boolean");
}
if (process.argv[2] === "s2.js") await import(moduleUrl("s2.js"));
