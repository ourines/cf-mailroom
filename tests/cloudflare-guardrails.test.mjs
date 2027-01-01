import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function parseConfig(text) {
  return JSON.parse(text);
}

function assertProductionConfig(config) {}

function assertWorker(source) {}

const production = {
  main: "src/worker/index.ts",
  preview_urls: false,
  r2_buckets: [{ binding: "RAW", bucket_name: "example" }],
};

test("the production config and Worker entry meet the billing and safety rules", () => {
  const config = parseConfig(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
  assertProductionConfig(config);
  assertWorker(readFileSync(new URL("../src/worker/index.ts", import.meta.url), "utf8"));
});

test("JSONC allows comments and trailing commas without changing string contents", () => {
  const config = parseConfig(`{
    // "main": "src/worker/dev.ts",
    "paths": ["https://example.com/a/*", "/*literal*/", ",}",], /* trailing comment */
  }`);
  assert.deepEqual(config.paths, ["https://example.com/a/*", "/*literal*/", ",}"]);
  assert.throws(() => parseConfig('{"preview_urls": }'), /wrangler\.jsonc/);
});

test("even empty Cron or Durable Objects declarations are forbidden", () => {
  for (const crons of [[], ["* * * * *"]]) {
    assert.throws(() => assertProductionConfig({ ...production, triggers: { crons } }), /remove triggers\.crons/i);
  }
  assert.throws(() => assertProductionConfig({ ...production, durable_objects: {} }), /remove durable_objects/i);
});

test("scheduled handlers cannot be defined or exported in the Worker entry", () => {
  for (const source of [
    "export default { async scheduled() {} } satisfies ExportedHandler;",
    'export default { "scheduled": run };',
    'export default { ["scheduled"]: async () => {} };',
    "export default { scheduled };",
    "export async function scheduled() {}",
    "export const scheduled = run;",
    "export { run as scheduled };",
    'addEventListener("scheduled", run);',
  ]) {
    assert.throws(() => assertWorker(source), /remove .*scheduled/i, source);
  }
});

test("references to scheduled in comments, types and strings are harmless", () => {
  assertWorker(`
    // async scheduled() {}
    type Event = { scheduled: boolean };
    export default { fetch() { return new Response("scheduled: run"); } };
  `);
});

test("every consumer needs an integer retry limit from 1 through 5 and a named DLQ", () => {
  const first = { queue: "first", max_retries: 1, dead_letter_queue: "failed" };
  const second = { ...first, queue: "second", max_retries: 5 };
  const check = consumer => assertProductionConfig({ ...production, queues: { consumers: [first, consumer] } });

  check(second);
  for (const max_retries of [undefined, null, 0, -1, 1.5, 6, Infinity, "3"]) {
    assert.throws(() => check({ ...second, max_retries }), /consumers\[1\].*max_retries.*1.*5/);
  }
  for (const dead_letter_queue of [undefined, "", "  ", 42]) {
    assert.throws(() => check({ ...second, dead_letter_queue }), /consumers\[1\].*non-empty dead_letter_queue/);
  }
});

test("private mail storage requires the RAW R2 binding", () => {
  for (const r2_buckets of [undefined, [], [{ binding: "OTHER", bucket_name: "RAW" }]]) {
    assert.throws(() => assertProductionConfig({ ...production, r2_buckets }), /bind .*RAW/i);
  }
});

test("production excludes dev entry points, dev config references and preview URLs", () => {
  assertProductionConfig(production);
  for (const main of ["src/worker/dev.ts", "./other.dev.ts", "wrangler.dev.jsonc"]) {
    assert.throws(() => assertProductionConfig({ ...production, main }), /use src\/worker\/index\.ts/i);
  }
  const build = { command: "build --config wrangler.dev.jsonc" };
  assert.throws(() => assertProductionConfig({ ...production, build }), /remove .*wrangler\.dev/i);
  for (const preview_urls of [undefined, true, "false"]) {
    assert.throws(() => assertProductionConfig({ ...production, preview_urls }), /set preview_urls to false/i);
  }
});
