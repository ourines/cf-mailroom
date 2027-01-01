import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { cloudflareQueryOptions, oauthFeedback } from "../src/web/cloudflare.ts";

test("Cloudflare queries opt out of workspace polling and automatic retries", () => {
  const client = new QueryClient({ defaultOptions: { queries: { refetchInterval: 30_000 } } });
  const options = client.defaultQueryOptions(cloudflareQueryOptions);
  for (const field of ["refetchInterval", "refetchOnWindowFocus", "refetchOnReconnect", "retry"]) {
    assert.equal(options[field], false, field);
  }
});

test("OAuth feedback cleans only callback parameters and never displays provider input", () => {
  const success = oauthFeedback(new URLSearchParams("settings=domains&cf_oauth=connected&keep=1"));
  assert.equal(success.remaining.toString(), "keep=1");
  assert.equal(success.connected, true);
  const failure = oauthFeedback(new URLSearchParams("cf_oauth=error&cf_reason=private&keep=1"));
  assert.equal(failure.remaining.toString(), "keep=1");
  assert.equal(failure.connected, false);
  assert.doesNotMatch(failure.message, /private/);
  assert.match(oauthFeedback(new URLSearchParams("cf_oauth=error&cf_reason=invalid_state")).message, /expired/i);
  assert.equal(oauthFeedback(new URLSearchParams("settings=domains")), null);
});
