import assert from "node:assert/strict";
import test from "node:test";
import { resendExamples, toggleDomain } from "../src/web/api-keys.ts";

test("clearing the last domain never silently grants access to all active domains", () => {
  const first = toggleDomain(null, "example.com");
  const both = toggleDomain(first, "other.example");
  assert.deepEqual(first, ["example.com"]);
  assert.deepEqual(both, ["example.com", "other.example"]);
  assert.deepEqual(toggleDomain(first, "example.com"), []);
  assert.deepEqual(toggleDomain(both, null), null);
});

test("copyable examples use the current origin and reference the key only through the environment", () => {
  const origin = "https://app.example.com:8443";
  const { environment, curl, node } = resendExamples(origin);
  assert.ok(environment.includes("RESEND_BASE_URL=" + origin));
  assert.ok(curl.includes(origin + "/emails"));
  assert.ok(curl.includes("Bearer $RESEND_API_KEY"));
  assert.ok(node.includes("process.env.RESEND_API_KEY"));
  assert.ok(node.includes(origin) && node.includes("emails.send("));
  assert.ok(![curl, node, environment].some(value => value.includes("mr_live_")));
});
