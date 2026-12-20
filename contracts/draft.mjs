import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const load = name => JSON.parse(readFileSync(new URL(name, import.meta.url), "utf8"));
const spec = load("shared.json");
const schema = load("draft.schema.json");
const { valid, invalid } = load("draft.cases.json");

// Only the keywords in these fixtures. Fail loudly if the draft grows.
function matches(value, rules) {
  return Object.entries(rules).every(([key, arg]) => {
    switch (key) {
      case "$schema": case "title": return true;
      case "oneOf": return arg.filter(branch => matches(value, branch)).length === 1;
      case "const": return value === arg;
      case "enum": return arg.includes(value);
      case "type":
        if (arg === "integer") return Number.isInteger(value);
        if (arg === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
        assert.equal(arg, "string");
        return typeof value === "string";
      case "minimum": return value >= arg;
      case "maxLength": return [...value].length <= arg;
      case "pattern": return new RegExp(arg, "u").test(value);
      case "required": return arg.every(field => Object.hasOwn(value, field));
      case "additionalProperties":
        assert.equal(arg, false);
        return Object.keys(value).every(field => Object.hasOwn(rules.properties, field));
      case "properties":
        return Object.entries(arg).every(([field, rule]) =>
          !Object.hasOwn(value, field) || matches(value[field], rule));
      default: throw new Error("Unsupported fixture keyword " + key);
    }
  });
}

for (const sample of valid) {
  assert.ok(matches(sample, schema), JSON.stringify(sample));
  if (sample.event) {
    assert.equal(sample.owner, spec.codex[sample.event]);
    assert.equal(sample.file, spec.codex.file);
  }
  if (sample.tool) assert.equal(spec.tools[sample.tool], "inspected_code");
}
for (const { base, patch } of invalid) {
  assert.ok(valid[base]);
  assert.ok(!matches({ ...valid[base], ...patch }, schema), JSON.stringify(patch));
}
console.log(`PASS disabled drafts: ${valid.length} valid, ${invalid.length} rejected`);
