#!/usr/bin/env node
/**
 * Publish guard for @facelessbrain/mcp. Runs before `npm publish` (prepublishOnly), in the public
 * repository's publish workflow, and by hand:
 *   node scripts/verify-pack.mjs
 *
 * This folder IS the public repository (github.com/facelessbrain/facelessbrain-mcp): it may hold only
 * the files in PUBLIC_REPO_FILES and nothing else of FacelessBrain. The guard stops when:
 *   - the folder holds any file outside PUBLIC_REPO_FILES (other code must never reach the public repo);
 *   - the npm package would contain any file other than PACKED_FILES;
 *   - any public file looks like it holds a secret (API key, private key, token, JWT, .env line,
 *     a URL with a password);
 *   - any public file holds personal or infrastructure data (an email address other than the
 *     public support address, an IP address other than 127.0.0.1, a real home-folder path);
 *   - any public file points into the private codebase (react-frontend, prisma, "../../" imports);
 *   - the version in package.json and BRIDGE_VERSION in lib/bridge.mjs differ;
 *   - the license is not MIT.
 * It never prints a matched value, only the file name and the kind of match.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export const PACKED_FILES = ["LICENSE", "README.md", "bin/cli.mjs", "lib/bridge.mjs", "package.json"];
export const PUBLIC_REPO_FILES = [
  ".github/workflows/publish.yml",
  ".gitignore",
  "LICENSE",
  "README.md",
  "bin/cli.mjs",
  "lib/bridge.mjs",
  "package.json",
  "scripts/verify-pack.mjs",
];
const IGNORED_DIRS = new Set([".git", "node_modules"]);

const SECRET_PATTERNS = [
  ["FacelessBrain API key", /fl_(live|test)_[A-Za-z0-9_-]{16,}/],
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["npm token", /npm_[A-Za-z0-9]{30,}/],
  ["GitHub token", /gh[pousr]_[A-Za-z0-9]{30,}/],
  ["AWS access key", /AKIA[0-9A-Z]{16}/],
  ["environment assignment of a secret", /^\s*[A-Z0-9_]*(SECRET|PASSWORD|TOKEN|PRIVATE_KEY)[A-Z0-9_]*\s*=\s*\S{8,}/m],
  ["payment or AI provider key", /\b[rsp]k_(live|test)_[A-Za-z0-9]{10,}|\bsk-(ant-)?[A-Za-z0-9_-]{20,}/],
  ["Slack token", /xox[abpr]-[A-Za-z0-9-]{10,}/],
  ["Google API key", /AIza[0-9A-Za-z_-]{35}/],
  ["JSON Web Token", /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["URL with a user name and password", /[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"`]+:[^\s/@'"`]+@/i],
];
// Personal or infrastructure data. Applied to every public file, this one included.
const PERSONAL_DATA_PATTERNS = [
  [
    "email address (only the public support address is allowed)",
    /[A-Za-z0-9._%+-]+@(?!facelessbrain\.com\b)(?!users\.noreply\.github\.com\b)[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/,
  ],
  ["IP address (only 127.0.0.1 is allowed)", /\b(?!127\.0\.0\.1\b)(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/],
  ["real home-folder path (use /Users/you)", /(\/Users\/|\/home\/|[A-Za-z]:\\Users\\)(?!you\b)[A-Za-z0-9._-]+/],
];
const PRIVATE_CODE_PATTERNS = [
  ["reference to the private web app", /react-frontend/],
  ["reference to the private database schema", /prisma\/schema/],
  ["path that leaves this package (../../)", /["'`]\.\.\/\.\.\//],
];

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      out.push(...walk(join(dir, entry.name)));
    } else {
      out.push(relative(root, join(dir, entry.name)).split(sep).join("/"));
    }
  }
  return out;
}

const problems = [];

const repoFiles = walk(root).sort();
const strayRepo = repoFiles.filter((f) => !PUBLIC_REPO_FILES.includes(f));
const missingRepo = PUBLIC_REPO_FILES.filter((f) => !repoFiles.includes(f));
if (strayRepo.length) problems.push(`files that must not be in the public repository: ${strayRepo.join(", ")}`);
if (missingRepo.length) problems.push(`missing files in the public repository: ${missingRepo.join(", ")}`);

const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
const packed = JSON.parse(
  execFileSync(npmCmd, ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8" }),
);
const files = packed[0].files.map((f) => f.path).sort();
const extra = files.filter((f) => !PACKED_FILES.includes(f));
const missing = PACKED_FILES.filter((f) => !files.includes(f));
if (extra.length) problems.push(`unexpected files in the package: ${extra.join(", ")}`);
if (missing.length) problems.push(`missing files in the package: ${missing.join(", ")}`);

const self = "scripts/verify-pack.mjs";
for (const f of [...new Set([...repoFiles, ...files])]) {
  let text;
  try {
    text = readFileSync(join(root, f), "utf8");
  } catch {
    continue;
  }
  for (const [label, re] of SECRET_PATTERNS) {
    if (re.test(text)) problems.push(`${f}: looks like it contains a ${label}`);
  }
  for (const [label, re] of PERSONAL_DATA_PATTERNS) {
    if (re.test(text)) problems.push(`${f}: contains an ${label}`.replace("an real", "a real"));
  }
  if (f === self) continue; // this file names the patterns it searches for
  for (const [label, re] of PRIVATE_CODE_PATTERNS) {
    if (re.test(text)) problems.push(`${f}: contains a ${label}`);
  }
}

const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const bridge = readFileSync(join(root, "lib/bridge.mjs"), "utf8");
const m = bridge.match(/export const BRIDGE_VERSION = "([^"]+)"/);
if (!m || m[1] !== pkg.version) problems.push("BRIDGE_VERSION in lib/bridge.mjs does not match package.json version");
// npm silently drops a bin entry it cannot use (it did once for "./bin/cli.mjs"): without it `npx` has nothing to run.
const bins = pkg.bin && typeof pkg.bin === "object" ? Object.entries(pkg.bin) : [];
if (bins.length !== 1 || bins[0][0] !== "facelessbrain-mcp" || bins[0][1] !== "bin/cli.mjs") {
  problems.push('package.json "bin" must be exactly { "facelessbrain-mcp": "bin/cli.mjs" } (no leading "./")');
}
if (pkg.private === true && process.env.npm_command === "publish") problems.push('package.json is still "private": true');
if (pkg.license !== "MIT") problems.push('package.json "license" must be "MIT"');
if (!/^MIT License\n/.test(readFileSync(join(root, "LICENSE"), "utf8"))) problems.push("LICENSE is not the MIT license");

if (problems.length) {
  process.stderr.write(`verify-pack: STOP\n- ${problems.join("\n- ")}\n`);
  process.exit(1);
}
process.stdout.write(`verify-pack: OK (${files.length} files, version ${pkg.version})\n`);
