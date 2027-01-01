import assert from "node:assert/strict";
import test from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { cloudflareQueryOptions, oauthFeedback, splitInboxInput } from "../src/web/cloudflare.ts";

test("Cloudflare queries opt out of workspace polling and automatic retries", () => {
  const client = new QueryClient({ defaultOptions: { queries: { refetchInterval: 30_000 } } });
  const options = client.defaultQueryOptions(cloudflareQueryOptions);
  for (const field of ["refetchInterval", "refetchOnWindowFocus", "refetchOnReconnect", "retry"]) {
    assert.equal(options[field], false, field);
  }
});

test("inbox addresses select a zone or fill the custom domain without changing plain prefixes", () => {
  const zones = [{ id: "z1", name: "Example.COM" }];
  assert.equal(splitInboxInput("Support", zones), null);
  assert.equal(splitInboxInput("", zones), null);
  assert.deepEqual(splitInboxInput(" Hi+Shop @ EXAMPLE.com ", zones), {
    localPart: "hi+shop", selected: "z1", custom: "",
  });
  assert.deepEqual(splitInboxInput("Hi@ Other.Example.com ", zones), {
    localPart: "hi", selected: "custom", custom: "other.example.com",
  });
  assert.deepEqual(splitInboxInput(" Hi@ ", zones), { localPart: "hi", selected: null, custom: null });
  assert.deepEqual(splitInboxInput("Hi@bad domain", []), { localPart: "hi", selected: null, custom: null });
  assert.deepEqual(splitInboxInput("Hi@one@two", []), { localPart: "hi", selected: "custom", custom: "one@two" });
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
