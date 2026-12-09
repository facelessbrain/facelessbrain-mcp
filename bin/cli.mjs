#!/usr/bin/env node
import { readApiKeyFile, startStdioBridge, validateBridgeBaseUrl } from "../lib/bridge.mjs";

// MCP-17: the API key is only ever sent over HTTPS (plain http allowed for localhost development only).
const baseUrl = validateBridgeBaseUrl(process.env.FACELESS_MCP_URL || "https://facelessbrain.com");
if (!baseUrl) {
  process.stderr.write("[facelessbrain-mcp] FACELESS_MCP_URL must be an https:// URL (http only for localhost).\n");
  process.exit(1);
}

// SA-15: the key can live in a file only you can read (FACELESS_API_KEY_FILE) instead of in
// the AI app's config file. The file must not be readable by other users.
// When both are set, the key file wins: it is the safer, documented place for the key.
let apiKey = (process.env.FACELESS_API_KEY || "").trim();
const keyFile = (process.env.FACELESS_API_KEY_FILE || "").trim();
if (keyFile) {
  const loaded = await readApiKeyFile(keyFile);
  if (!loaded.ok) {
    process.stderr.write(`[facelessbrain-mcp] ${loaded.message}\n`);
    process.exit(1);
  }
  apiKey = loaded.key;
}

if (!apiKey) {
  process.stderr.write("[facelessbrain-mcp] Missing FACELESS_API_KEY (or FACELESS_API_KEY_FILE) environment variable.\n");
  process.exit(1);
}

startStdioBridge({ baseUrl, apiKey });
