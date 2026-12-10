import { lstat, open, realpath } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, extname, isAbsolute, join, resolve, sep } from "node:path";
import readline from "node:readline";

/** Kept equal to package.json "version" (checked by scripts/verify-pack.mjs and the publish workflow). */
export const BRIDGE_VERSION = "1.0.0";
const USER_AGENT = `facelessbrain-mcp/${BRIDGE_VERSION}`;

/**
 * MCP-27: never wait forever on the network. A tool call (including a quote or a job start)
 * gets 2 minutes; a file upload (up to 100 MB on a slow line) gets 15 minutes.
 */
export const RPC_TIMEOUT_MS = 2 * 60 * 1000;
export const UPLOAD_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Redirects are never followed. On a redirect to another host, fetch drops the Authorization
 * header but would still send the upload ticket header and (307/308) the whole request body,
 * i.e. the customer's file. FACELESS_MCP_URL must be the exact server address.
 */
const NO_REDIRECT = "error";
const UNREACHABLE_MESSAGE =
  "Could not reach the FacelessBrain server (network error, or FACELESS_MCP_URL is not the exact server address such as https://facelessbrain.com; redirects are not followed).";

const LOCAL_UPLOAD_LIMITS = {
  image: 50 * 1024 * 1024,
  video: 100 * 1024 * 1024,
  audio: 30 * 1024 * 1024,
};

/**
 * MCP-17: the bridge reads ONLY media files inside folders the user allowed.
 * Default: ~/Pictures, ~/Movies, ~/Videos, ~/Music.
 * - ~/Desktop is OFF by default (owner 2026-12-10, SA-20 F5): macOS saves screenshots there
 *   (OTP, bank pages, ID cards), so a customer adds it only on purpose.
 * - ~/Downloads is OFF by default (SA-15): anything a web page drops there would be readable.
 * FACELESS_MCP_ALLOWED_DIRS ADDS folders to the default (absolute paths or ~/…, separated by the
 * OS path delimiter: ":" on macOS/Linux, ";" on Windows), e.g. "~/Desktop:/Volumes/Work/Media".
 * Relative paths are ignored. Hidden files and folders (".ssh", ".env", …) are never read,
 * symlinks are resolved before the check, and only image / video / audio extensions are accepted.
 */
const ALLOWED_EXTENSIONS = {
  image: new Set([".png", ".jpg", ".jpeg", ".webp", ".heic", ".heif", ".gif", ".svg"]),
  video: new Set([".mp4", ".mov", ".webm", ".m4v"]),
  audio: new Set([".mp3", ".wav", ".m4a", ".ogg", ".webm", ".aac", ".flac"]),
};
const DEFAULT_ALLOWED_SUBDIRS = ["Pictures", "Movies", "Videos", "Music"];
const NOT_ALLOWED_MESSAGE =
  "This file cannot be read by the FacelessBrain bridge. Put the media file in Pictures, Movies, Videos or Music, or add its folder (for example ~/Desktop) to FACELESS_MCP_ALLOWED_DIRS, then try again.";

function expandHome(dir, home) {
  if (dir === "~") return home;
  if (dir.startsWith("~/") || dir.startsWith("~\\")) return join(home, dir.slice(2));
  return dir;
}

/** The default folders plus every folder listed in FACELESS_MCP_ALLOWED_DIRS (no duplicates). */
export function defaultAllowedDirs(env = process.env, home = homedir()) {
  const configured = typeof env.FACELESS_MCP_ALLOWED_DIRS === "string" ? env.FACELESS_MCP_ALLOWED_DIRS.trim() : "";
  const added = configured
    ? configured.split(delimiter).map((d) => d.trim()).filter(Boolean).map((d) => expandHome(d, home))
    : [];
  return [...new Set([...DEFAULT_ALLOWED_SUBDIRS.map((d) => join(home, d)), ...added])];
}

async function realDirs(dirs) {
  const out = [];
  for (const d of dirs) {
    if (!isAbsolute(d)) continue;
    try {
      out.push(await realpath(d));
    } catch {
      // folder does not exist on this machine — skip it
    }
  }
  return out;
}

/** Returns the real path when the file may be read, else null (one message for "missing" and "not allowed"). */
export async function resolveAllowedLocalFile(filePath, kind, allowedDirs) {
  if (typeof filePath !== "string" || !filePath.trim()) return null;
  const raw = filePath.trim();
  const expanded = raw.startsWith("~") ? join(homedir(), raw.slice(1)) : raw;
  if (!isAbsolute(expanded)) return null;
  let real;
  try {
    real = await realpath(resolve(expanded));
  } catch {
    return null;
  }
  const exts = ALLOWED_EXTENSIONS[kind];
  if (!exts || !exts.has(extname(real).toLowerCase())) return null;
  const roots = await realDirs(allowedDirs);
  const root = roots.find((r) => real === r || real.startsWith(r.endsWith(sep) ? r : r + sep));
  if (!root) return null;
  const relative = real.slice(root.length).split(sep).filter(Boolean);
  if (relative.some((segment) => segment.startsWith("."))) return null;
  return real;
}

/**
 * SA-15: load the API key from a file only the user can read.
 * Refused: a missing file, a symlink, a file other users can read or write (POSIX), or
 * anything that is not one fl_live_ key. The key itself is never printed.
 */
export async function readApiKeyFile(path, platform = process.platform) {
  const expanded = typeof path === "string" && path.startsWith("~") ? join(homedir(), path.slice(1)) : path;
  if (typeof expanded !== "string" || !isAbsolute(expanded)) {
    return { ok: false, message: "FACELESS_API_KEY_FILE must be an absolute path." };
  }
  let fh;
  try {
    fh = await open(expanded, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return { ok: false, message: "FACELESS_API_KEY_FILE cannot be opened (missing, or a symlink)." };
  }
  try {
    const info = await fh.stat();
    if (!info.isFile() || info.size > 4096) return { ok: false, message: "FACELESS_API_KEY_FILE must be a small regular file." };
    if (platform !== "win32" && (info.mode & 0o077) !== 0) {
      return { ok: false, message: "FACELESS_API_KEY_FILE can be read by other users. Run: chmod 600 <file>" };
    }
    const key = (await fh.readFile("utf8")).trim();
    if (!/^fl_live_[A-Za-z0-9_-]{16,200}$/.test(key)) {
      return { ok: false, message: "FACELESS_API_KEY_FILE does not contain one FacelessBrain API key (fl_live_…)." };
    }
    return { ok: true, key };
  } finally {
    await fh.close().catch(() => {});
  }
}

export function validateBridgeBaseUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return null;
  return u.origin;
}

function jsonRpcError(id, code, message, data) {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

function mcpTextError(message, code = "invalid_input") {
  const payload = { ok: false, code, message };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

/**
 * Add `file_path` to `upload_asset` when running through the local stdio bridge
 * so local AI clients (Claude Desktop, Codex, Cursor, Antigravity) can upload
 * local images, videos, and audio files directly without manual steps.
 */
export function enhanceToolsListResult(result) {
  if (!result || typeof result !== "object" || !Array.isArray(result.tools)) return result;
  return {
    ...result,
    tools: result.tools.map((tool) => {
      if (!tool || tool.name !== "upload_asset" || !tool.inputSchema || typeof tool.inputSchema !== "object") {
        return tool;
      }
      const props = { ...(tool.inputSchema.properties || {}) };
      props.file_path = {
        type: "string",
        description: "Local file path on this machine to upload automatically via single-use ticket.",
      };
      return {
        ...tool,
        description:
          "FacelessBrain: Import a local file (file_path), HTTPS URL (url), or small base64 payload (<=1MB) directly into your FacelessBrain library.",
        inputSchema: {
          ...tool.inputSchema,
          properties: props,
        },
      };
    }),
  };
}

export async function forwardMcpRpc({
  baseUrl,
  apiKey,
  payload,
  fetchImpl = fetch,
}) {
  const endpoint = `${baseUrl.replace(/\/+$/, "")}/api/mcp`;
  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      redirect: NO_REDIRECT,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": USER_AGENT,
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
  } catch {
    return jsonRpcError(payload?.id ?? null, -32001, UNREACHABLE_MESSAGE);
  }
  const text = await res.text();
  if (!res.ok) {
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {}
    const msg = parsed?.error?.message || `Remote MCP server returned HTTP ${res.status}`;
    return jsonRpcError(payload?.id ?? null, parsed?.error?.code || -32001, msg);
  }
  if (!text) return null;
  return JSON.parse(text);
}

/**
 * SA-15: read a checked file through ONE open handle.
 * - O_NOFOLLOW: the final path part may not be a symlink at open time;
 * - the handle's dev/inode must equal the path re-checked after opening (folder swap race);
 * - size comes from the handle, and at most maxBytes + 1 bytes are read.
 */
export async function readCheckedLocalFile(requestedPath, checkedPath, kind, allowedDirs, maxBytes) {
  let fh;
  try {
    fh = await open(checkedPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return { ok: false, message: NOT_ALLOWED_MESSAGE };
  }
  try {
    const info = await fh.stat();
    if (!info.isFile()) return { ok: false, message: NOT_ALLOWED_MESSAGE };
    const again = await resolveAllowedLocalFile(requestedPath, kind, allowedDirs);
    if (again !== checkedPath) return { ok: false, message: NOT_ALLOWED_MESSAGE };
    const now = await lstat(again);
    if (now.dev !== info.dev || now.ino !== info.ino) return { ok: false, message: NOT_ALLOWED_MESSAGE };
    if (info.size <= 0) return { ok: false, message: "Local file is empty." };
    if (info.size > maxBytes) {
      const mb = Math.round(maxBytes / (1024 * 1024));
      return { ok: false, message: `File exceeds maximum ${kind} limit (${mb} MB).` };
    }
    const buf = Buffer.alloc(Math.min(info.size, maxBytes) + 1);
    let total = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total >= buf.length) break;
    }
    // The file could have grown or shrunk after the size check: judge the bytes actually read.
    if (total <= 0 || total > maxBytes) return { ok: false, message: NOT_ALLOWED_MESSAGE };
    return { ok: true, bytes: buf.subarray(0, total) };
  } catch {
    return { ok: false, message: NOT_ALLOWED_MESSAGE };
  } finally {
    await fh.close().catch(() => {});
  }
}

export async function uploadLocalFileViaBridge({
  baseUrl,
  apiKey,
  kind,
  filePath: requestedPath,
  rpcId = "upload",
  fetchImpl = fetch,
  allowedDirs = defaultAllowedDirs(),
}) {
  if (!["image", "video", "audio"].includes(kind)) {
    return { ok: false, toolResult: mcpTextError("kind must be 'image', 'video', or 'audio'.") };
  }
  if (typeof requestedPath !== "string" || !requestedPath.trim()) {
    return { ok: false, toolResult: mcpTextError("file_path must be a non-empty local path.") };
  }

  // MCP-17: folder + extension allowlist, symlinks resolved, hidden paths refused.
  const filePath = await resolveAllowedLocalFile(requestedPath, kind, allowedDirs);
  if (!filePath) {
    return { ok: false, toolResult: mcpTextError(NOT_ALLOWED_MESSAGE, "invalid_input") };
  }
  // SA-15: open the file ONCE and read from that handle. The check above and the read below
  // are tied together: the opened file must be the same inode as the checked path, so a
  // symlink or folder swapped in between cannot make the bridge read something else.
  const maxBytes = LOCAL_UPLOAD_LIMITS[kind];
  const opened = await readCheckedLocalFile(requestedPath, filePath, kind, allowedDirs, maxBytes);
  if (!opened.ok) {
    return { ok: false, toolResult: mcpTextError(opened.message, "invalid_input") };
  }
  const fileBytes = opened.bytes;

  // 1. Obtain a single-use upload ticket through the authenticated MCP server
  const ticketRpc = await forwardMcpRpc({
    baseUrl,
    apiKey,
    fetchImpl,
    payload: {
      jsonrpc: "2.0",
      id: rpcId,
      method: "tools/call",
      params: {
        name: "upload_asset",
        arguments: {
          kind,
          mode: "ticket",
          filename: basename(filePath),
        },
      },
    },
  });

  if (ticketRpc?.error) {
    return { ok: false, toolResult: mcpTextError(ticketRpc.error.message || "Could not obtain upload ticket.") };
  }
  const ticketData = ticketRpc?.result?.structuredContent;
  const uploadUrl = typeof ticketData?.upload_url === "string"
    ? ticketData.upload_url
    : ticketData?.ticket
      ? `${baseUrl.replace(/\/+$/, "")}/api/mcp/upload?ticket=${encodeURIComponent(ticketData.ticket)}`
      : null;

  if (!uploadUrl) {
    const remoteMsg = ticketRpc?.result?.content?.[0]?.text || "Could not obtain single-use upload URL.";
    return { ok: false, toolResult: mcpTextError(remoteMsg) };
  }

  // Always target the configured origin when ticket URL is returned, to prevent credential leakage to mismatched hosts.
  let targetUrl;
  let ticket = typeof ticketData?.ticket === "string" ? ticketData.ticket : "";
  try {
    const parsedTicket = new URL(uploadUrl);
    const configured = new URL(baseUrl);
    parsedTicket.protocol = configured.protocol;
    parsedTicket.host = configured.host;
    // MCP-22: move the single-use ticket out of the URL into a header.
    ticket = parsedTicket.searchParams.get("ticket") || ticket;
    parsedTicket.searchParams.delete("ticket");
    targetUrl = parsedTicket.toString();
  } catch {
    return { ok: false, toolResult: mcpTextError("Received malformed upload URL from server.") };
  }

  const form = new FormData();
  form.append("file", new Blob([fileBytes]), basename(filePath));
  form.append("kind", kind);

  let upRes;
  try {
    upRes = await fetchImpl(targetUrl, {
      method: "POST",
      redirect: NO_REDIRECT,
      headers: {
        "user-agent": USER_AGENT,
        authorization: `Bearer ${apiKey}`,
        ...(ticket ? { "x-mcp-upload-ticket": ticket } : {}),
      },
      body: form,
      signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, toolResult: mcpTextError(UNREACHABLE_MESSAGE, "upstream_unreachable") };
  }

  const upJson = await upRes.json().catch(() => ({}));
  if (!upRes.ok) {
    const msg = upJson?.error?.message || `File upload failed (HTTP ${upRes.status}).`;
    return { ok: false, toolResult: mcpTextError(msg) };
  }

  return {
    ok: true,
    toolResult: {
      isError: false,
      content: [{ type: "text", text: JSON.stringify(upJson) }],
      structuredContent: upJson,
    },
  };
}

export async function handleStdioRpcMessage(
  msg,
  { baseUrl, apiKey, fetchImpl = fetch, allowedDirs },
) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return jsonRpcError(msg?.id ?? null, -32600, "Invalid JSON-RPC 2.0 request");
  }

  // Notifications carry no id and expect no reply
  if (msg.id === undefined || msg.method.startsWith("notifications/")) {
    await forwardMcpRpc({ baseUrl, apiKey, payload: msg, fetchImpl }).catch(() => null);
    return null;
  }

  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments;
    if (name === "upload_asset" && args && typeof args === "object" && typeof args.file_path === "string") {
      const { toolResult } = await uploadLocalFileViaBridge({
        baseUrl,
        apiKey,
        kind: args.kind,
        filePath: args.file_path,
        rpcId: msg.id,
        fetchImpl,
        ...(allowedDirs ? { allowedDirs } : {}),
      });
      return { jsonrpc: "2.0", id: msg.id, result: toolResult };
    }
  }

  const response = await forwardMcpRpc({ baseUrl, apiKey, payload: msg, fetchImpl });
  if (!response) return null;
  if (msg.method === "tools/list" && response.result) {
    return { ...response, result: enhanceToolsListResult(response.result) };
  }
  return response;
}

export function startStdioBridge({ baseUrl, apiKey, input = process.stdin, output = process.stdout, fetchImpl = fetch }) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  let pending = Promise.resolve();
  rl.on("line", (line) => {
    pending = pending.then(async () => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        output.write(`${JSON.stringify(jsonRpcError(null, -32700, "Parse error"))}\n`);
        return;
      }
      try {
        const reply = await handleStdioRpcMessage(parsed, { baseUrl, apiKey, fetchImpl });
        if (reply) {
          output.write(`${JSON.stringify(reply)}\n`);
        }
      } catch (err) {
        // Never echo local error text (paths, hostnames) back to the AI client.
        void err;
        output.write(`${JSON.stringify(jsonRpcError(parsed?.id ?? null, -32603, "Bridge request failed"))}\n`);
      }
    });
  });
}
