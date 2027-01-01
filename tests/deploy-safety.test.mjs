import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { unstable_readConfig } from "wrangler";
import pkg from "../package.json" with { type: "json" };
import { deployWithVapid } from "../scripts/deploy.mjs";

test("deploy builds and uploads without running remote migrations", () => {
  assert.equal(pkg.scripts.deploy, "npm run build && node scripts/deploy.mjs");
});

test("remote migrations require a separate command using the production config", () => {
  assert.equal(pkg.scripts["db:migrate"], "wrangler d1 migrations apply DB --remote --config wrangler.jsonc");
});

test("the production config keeps MCP sending enabled", () => {
  const config = unstable_readConfig({ config: "wrangler.jsonc" });
  assert.notEqual(String(config.vars.MCP_SEND_ENABLED), "false");
});

const production = { name: "my-app", configPath: "wrangler.jsonc", main: "src/worker/index.ts", preview_urls: false };

async function assertBlocked(t, config) {
  const run = t.mock.fn();
  await assert.rejects(deployWithVapid({ config, run }), /wrangler\.jsonc.*src\/worker\/index\.ts/);
  assert.equal(run.mock.callCount(), 0);
}

for (const overrides of [
  { configPath: "wrangler.dev.jsonc" },
  { configPath: "/project/wrangler.dev.json" },
  { configPath: "C:\\project\\wrangler.dev.toml" },
  { main: "src/worker/dev.ts" },
  { main: "/project/other/dev.ts" },
  { main: "C:\\project\\src\\worker\\dev.ts" },
  { preview_urls: true },
]) {
  test(`rejects ${JSON.stringify(overrides)} before invoking Wrangler`, async t => {
    await assertBlocked(t, { ...production, ...overrides });
  });
}

test("a generated Vite config cannot hide the dev config or a dev source entry", async t => {
  const dir = await mkdtemp(join(tmpdir(), "deploy-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const userConfigPath = join(dir, "wrangler.jsonc");
  const configPath = join(dir, "wrangler.json");
  const config = { ...production, configPath, userConfigPath, main: "index.js" };

  await writeFile(userConfigPath, JSON.stringify({ main: production.main }));
  await writeFile(configPath, JSON.stringify({ configPath: join(dir, "wrangler.dev.jsonc"), main: "index.js" }));
  await assertBlocked(t, config);

  await writeFile(userConfigPath, JSON.stringify({ main: "src/worker/dev.ts" }));
  await writeFile(configPath, JSON.stringify({ configPath: userConfigPath, main: "index.js" }));
  await assertBlocked(t, config);
});
