import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

function parseConfig(text) {
  const { config, error } = ts.parseConfigFileTextToJson("wrangler.jsonc", text);
  if (error) assert.fail(`Fix wrangler.jsonc syntax: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`);
  return config;
}

function assertProductionConfig(config) {
  assert.ok(!Object.hasOwn(config.triggers ?? {}, "crons"), "Remove triggers.crons from wrangler.jsonc. Cron is forbidden.");
  assert.ok(!Object.hasOwn(config, "durable_objects"), "Remove durable_objects from wrangler.jsonc.");

  const consumers = config.queues?.consumers ?? [];
  assert.ok(Array.isArray(consumers), "Define queues.consumers as an array in wrangler.jsonc.");
  for (const [index, consumer] of consumers.entries()) {
    const path = `wrangler.jsonc queues.consumers[${index}]`;
    const retries = consumer?.max_retries;
    assert.ok(Number.isInteger(retries) && retries >= 1 && retries <= 5,
      `${path} must set max_retries to an integer from 1 to 5.`);
    assert.ok(typeof consumer.dead_letter_queue === "string" && consumer.dead_letter_queue.trim(),
      `${path} must set a non-empty dead_letter_queue for exhausted jobs.`);
  }

  assert.ok(Array.isArray(config.r2_buckets) && config.r2_buckets.some(bucket => bucket?.binding === "RAW"),
    "Bind a private R2 bucket as RAW in wrangler.jsonc for original emails and attachments.");
  assert.ok(typeof config.main === "string" && config.main.trim() && !/dev\.ts|wrangler\.dev/i.test(config.main),
    "Use src/worker/index.ts as main in wrangler.jsonc. Dev entries are for local use only.");
  assert.ok(!/wrangler\.dev/i.test(JSON.stringify(config)), "Remove references to wrangler.dev.jsonc from wrangler.jsonc.");
  assert.equal(config.preview_urls, false, "Set preview_urls to false in wrangler.jsonc.");
}

function assertWorker(source) {
  const file = ts.createSourceFile("src/worker/index.ts", source, ts.ScriptTarget.Latest);

  function visit(node) {
    if (ts.isObjectLiteralElementLike(node) || ts.isClassElement(node) || ts.isFunctionDeclaration(node)
      || ts.isVariableDeclaration(node) || ts.isExportSpecifier(node)) {
      const name = node.name && ts.isComputedPropertyName(node.name) ? node.name.expression : node.name;
      if (name?.text === "scheduled") return true;
    }
    if (ts.isCallExpression(node) && node.expression.getText(file).endsWith("addEventListener")
      && node.arguments[0]?.text === "scheduled") return true;
    return ts.forEachChild(node, visit);
  }

  assert.ok(!visit(file), "Remove the scheduled handler from src/worker/index.ts. Cron is forbidden.");
}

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
    'self.addEventListener("scheduled", run);',
    "const worker = {}; worker.scheduled = run; export default worker;",
    'const worker = {}; worker["scheduled"] = run; export default worker;',
    "const scheduled = async () => {};",
    "export default class Worker { scheduled() {} }",
  ]) {
    assert.throws(() => assertWorker(source), /remove .*scheduled/i, source);
  }
});

test("references to scheduled in comments, types and strings are harmless", () => {
  assertWorker(`
    // async scheduled() {}
    type Event = { scheduled: boolean };
    export type { Event as scheduled };
    const scheduled = false;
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

test("environment overrides cannot bypass production rules", () => {
  const check = overrides => assertProductionConfig({ ...production, env: { production: overrides } });
  check({ main: "./src/worker/index.ts" });
  assert.throws(() => check({ triggers: { crons: [] } }), /env\.production.*triggers\.crons/);
  assert.throws(() => check({ durable_objects: {} }), /env\.production.*durable_objects/);
  assert.throws(() => check({ queues: { consumers: [{}] } }), /env\.production.*max_retries/);
  assert.throws(() => check({ r2_buckets: [] }), /env\.production.*RAW/);
  assert.throws(() => check({ main: "dev.ts" }), /env\.production.*src\/worker\/index\.ts/);
  assert.throws(() => check({ preview_urls: true }), /env\.production.*preview_urls/);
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
