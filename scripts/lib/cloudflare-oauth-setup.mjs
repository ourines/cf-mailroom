import { parseArgs } from "node:util";
import {
  CLOUDFLARE_OAUTH_CALLBACK_PATH, CLOUDFLARE_OAUTH_CLIENT_SCOPES,
} from "../../src/shared/cloudflare-oauth.ts";

const defaultName = "cf-mailroom";

// Only these fixed, locally authored messages are safe to show at the CLI boundary.
export class SetupError extends Error {}

export function parseOptions(args) {
  let values;
  try {
    ({ values } = parseArgs({ args, options: {
      help: { type: "boolean" },
      "print-token-url": { type: "boolean" },
      origin: { type: "string" },
      "account-id": { type: "string" },
      name: { type: "string", default: defaultName },
      token: { type: "string" },
      "permission-group-id": { type: "string" },
      "dry-run": { type: "boolean" },
      "write-secrets": { type: "boolean" },
      "no-write-secrets": { type: "boolean" },
    } }));
  } catch {
    // parseArgs includes untrusted input in its errors.
    throw new SetupError("Invalid arguments. Run with --help for usage.");
  }
  if (values["write-secrets"] && values["no-write-secrets"]) {
    throw new SetupError("Choose either --write-secrets or --no-write-secrets.");
  }
  if (values["account-id"] !== undefined) validateAccountId(values["account-id"]);
  for (const key of ["name", "permission-group-id", "token"]) {
    if (values[key] !== undefined && !values[key].trim()) {
      throw new SetupError("--" + key + " cannot be empty.");
    }
  }
  return values;
}

export function validateAccountId(id) {
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/i.test(id)) {
    throw new SetupError("Expected a 32-character hexadecimal account ID. Check --account-id.");
  }
  return id;
}

export function buildTokenUrl({ name = defaultName, permissionGroupId } = {}) {
  const groups = [{ key: "account_settings", type: "read" }];
  if (permissionGroupId !== undefined) {
    if (!permissionGroupId.trim()) throw new SetupError("--permission-group-id cannot be empty.");
    groups.push({ key: permissionGroupId.trim(), type: "edit" });
  }
  return "https://dash.cloudflare.com/?to=/:account/api-tokens&permissionGroupKeys=" +
    encodeURIComponent(JSON.stringify(groups)) + "&name=" + encodeURIComponent(name);
}

export function normalizeOrigin(input) {
  const value = input?.trim();
  // URL normalizes dot segments and empty credentials, so check the raw authority first.
  if (/^https?:\/\/[^\s@/?#*\\]+\/?$/i.test(value) && URL.canParse(value)) {
    const url = new URL(value);
    if (url.protocol === "https:" && !/^\.|\.\.|\*/.test(url.hostname)) return url.origin;
    if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/i.test(value)) {
      return url.origin;
    }
  }
  throw new SetupError("Pass --origin with an HTTPS origin (HTTP only for localhost or 127.0.0.1), without credentials, path, query or fragment.");
}

export function inferOrigin(routes) {
  const origins = new Set();
  if (!Array.isArray(routes)) return;
  for (const route of routes) {
    if (route?.custom_domain !== true) continue;
    if (typeof route.pattern !== "string" || !/^[\w.-]+$/.test(route.pattern)) return;
    try {
      origins.add(normalizeOrigin("https://" + route.pattern));
    } catch {
      return;
    }
  }
  if (origins.size === 1) return [...origins][0];
}

export function buildOAuthClientPayload({ origin, name = defaultName }) {
  return {
    client_name: name,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    redirect_uris: [normalizeOrigin(origin) + CLOUDFLARE_OAUTH_CALLBACK_PATH],
    token_endpoint_auth_method: "client_secret_basic",
    scopes: CLOUDFLARE_OAUTH_CLIENT_SCOPES,
  };
}
