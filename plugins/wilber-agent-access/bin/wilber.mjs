#!/usr/bin/env node

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

import { uploadBuildFile } from "./build-upload.mjs";
import { transferScopedFile } from "./file-transfer.mjs";
import { exportScopedAccount } from "./account-export.mjs";
import { renewScopedCredential, withCredentialLock } from "./scoped-renewal.mjs";

const VERSION = "0.13.0";
const DEFAULT_ENDPOINT = "https://app.wilbe.com/api/wilber/mcp";
const DEFAULT_KEYCHAIN_SERVICE = "com.wilbe.wilber-agent-access";
const DEFAULT_KEYCHAIN_ACCOUNT = "default";
const KEYCHAIN_KEY_PREFIX = "wb_key_v1_";
const META_DIRECTORY = ".wilber";
const META_FILE = "workflow.json";
const TEXT_EXTENSIONS = new Set([
  ".css", ".csv", ".html", ".js", ".json", ".jsx", ".md", ".mjs",
  ".py", ".sh", ".svg", ".toml", ".ts", ".tsx", ".txt", ".yaml", ".yml",
]);
let latestClientVersion = null;
let currentClientOperation = null;

class WilberCliError extends Error {
  constructor(message, { code = "wilber_error", status = null } = {}) {
    super(message);
    this.name = "WilberCliError";
    this.code = code;
    this.status = status;
  }
}

function endpoint() {
  return process.env.WILBER_API_URL || DEFAULT_ENDPOINT;
}

function configDirectory() {
  return process.env.WILBER_CONFIG_DIR || path.join(os.homedir(), ".config", "wilber");
}

function credentialPath() {
  return path.join(configDirectory(), "credentials.json");
}

function encryptedCredentialPath() {
  return path.join(configDirectory(), "credentials.enc.json");
}

function validatedKeychainIdentifier(value, label) {
  if (!/^[A-Za-z0-9._-]{1,160}$/.test(value)) {
    throw new WilberCliError(`Invalid ${label}.`, {
      code: "invalid_keychain_identifier",
    });
  }
  return value;
}

function keychainService() {
  return validatedKeychainIdentifier(
    process.env.WILBER_KEYCHAIN_SERVICE || DEFAULT_KEYCHAIN_SERVICE,
    "Keychain service",
  );
}

function keychainAccount() {
  return validatedKeychainIdentifier(
    process.env.WILBER_KEYCHAIN_ACCOUNT || DEFAULT_KEYCHAIN_ACCOUNT,
    "Keychain account",
  );
}

function mediaConfigDirectory() {
  return process.env.WILBER_MEDIA_CONFIG_DIR || path.join(configDirectory(), "media");
}

function youtubeConfigDirectory() {
  return process.env.WILBER_YOUTUBE_CONFIG_DIR || path.join(os.homedir(), ".wilbe", "youtube");
}

function parseArguments(input) {
  const positional = [];
  const flags = {};
  for (let index = 0; index < input.length; index += 1) {
    const item = input[index];
    if (!item.startsWith("--")) {
      positional.push(item);
      continue;
    }
    const [rawKey, inlineValue] = item.slice(2).split(/=(.*)/s, 2);
    if (inlineValue !== undefined) {
      flags[rawKey] = inlineValue;
      continue;
    }
    const next = input[index + 1];
    if (next && !next.startsWith("--")) {
      flags[rawKey] = next;
      index += 1;
    } else {
      flags[rawKey] = true;
    }
  }
  return { positional, flags };
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function safeRelativePath(relativePath) {
  if (
    !relativePath ||
    path.isAbsolute(relativePath) ||
    relativePath.includes("\\") ||
    relativePath.split("/").includes("..") ||
    relativePath.split("/").includes("")
  ) {
    throw new WilberCliError(`Unsafe workflow path: ${relativePath}`);
  }
  return relativePath;
}

function jsonOutput(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function line(value = "") {
  process.stdout.write(`${value}\n`);
}

function redactToken(value) {
  if (!value) return null;
  return `${value.slice(0, 12)}...${value.slice(-4)}`;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function detectClientHost() {
  const override = String(process.env.WILBER_CLIENT_HOST || "").toLowerCase();
  if (["claude", "codex", "grok-bot"].includes(override)) return override;
  if (
    process.env.CLAUDECODE ||
    process.env.CLAUDE_CODE_ENTRYPOINT ||
    process.env.CLAUDE_PLUGIN_ROOT
  ) return "claude";
  if (
    process.env.CODEX_HOME ||
    process.env.CODEX_THREAD_ID ||
    process.env.CODEX_MANAGED_BY_NPM
  ) return "codex";
  return "unknown";
}

function clientHeaders(surface, operation = currentClientOperation) {
  return {
    "X-Wilber-Client-Surface": surface,
    "X-Wilber-Client-Host": detectClientHost(),
    "X-Wilber-Client-Version": VERSION,
    ...(operation ? { "X-Wilber-Client-Operation": operation } : {}),
  };
}

function semanticVersionParts(value) {
  const match = String(value || "").match(/^(\d+)\.(\d+)\.(\d+)/);
  return match ? match.slice(1).map(Number) : null;
}

function isNewerVersion(candidate, installed = VERSION) {
  const left = semanticVersionParts(candidate);
  const right = semanticVersionParts(installed);
  if (!left || !right) return false;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return false;
}

function rememberLatestVersion(response) {
  const candidate = response.headers.get("x-wilber-latest-client-version");
  if (semanticVersionParts(candidate)) latestClientVersion = candidate;
}

function decryptMediaCredentialEnvelope({ requestId, privateKey, envelope }) {
  if (
    envelope?.version !== 1 ||
    envelope?.algorithm !== "X25519-HKDF-SHA256-AES-256-GCM"
  ) {
    throw new WilberCliError("Wilber returned an unsupported credential package.", {
      code: "unsupported_credential_package",
    });
  }
  const serverPublicKey = createPublicKey({ key: envelope.serverPublicKey, format: "jwk" });
  const sharedSecret = diffieHellman({ privateKey, publicKey: serverPublicKey });
  const key = Buffer.from(
    hkdfSync(
      "sha256",
      sharedSecret,
      Buffer.from(requestId, "utf8"),
      Buffer.from("wilber-media-credential-handoff-v1", "utf8"),
      32,
    ),
  );
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key,
    Buffer.from(envelope.nonce, "base64url"),
  );
  decipher.setAAD(Buffer.from(`wilber-media-credential-handoff-v1:${requestId}`, "utf8"));
  decipher.setAuthTag(Buffer.from(envelope.authTag, "base64url"));
  try {
    return JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, "base64url")),
        decipher.final(),
      ]).toString("utf8"),
    );
  } catch {
    throw new WilberCliError("The credential package could not be verified for this device.", {
      code: "credential_integrity_error",
    });
  }
}

function parseMediaAccounts(value) {
  const accounts = String(value || "opus,descript,youtube")
    .split(",")
    .map((account) => account.trim().toLowerCase())
    .filter(Boolean);
  const allowed = new Set(["opus", "descript", "youtube"]);
  if (!accounts.length || accounts.some((account) => !allowed.has(account))) {
    throw new WilberCliError("Media accounts must be opus, descript, youtube, or a comma-separated subset.");
  }
  return [...new Set(accounts)].sort();
}

async function writePrivateJson(filePath, value) {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  await chmod(path.dirname(filePath), 0o700);
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(filePath, 0o600);
}

async function installMediaCredentials(payload, accounts, force) {
  if (payload?.version !== 1 || typeof payload?.accounts !== "object") {
    throw new WilberCliError("Wilber returned an invalid credential package.");
  }
  for (const account of accounts) {
    if (!payload.accounts[account]) {
      throw new WilberCliError(`The credential package did not contain ${account}.`);
    }
  }

  const mediaJsonPath = path.join(mediaConfigDirectory(), "credentials.json");
  const mediaEnvPath = path.join(mediaConfigDirectory(), "credentials.env");
  const youtubeClientPath = path.join(youtubeConfigDirectory(), "client_secret.json");
  const youtubeTokenPath = path.join(youtubeConfigDirectory(), "token.json");
  const destinations = [];
  if (accounts.some((account) => account === "opus" || account === "descript")) {
    destinations.push(mediaJsonPath, mediaEnvPath);
  }
  if (accounts.includes("youtube")) destinations.push(youtubeClientPath, youtubeTokenPath);
  if (!force && destinations.some((destination) => existsSync(destination))) {
    throw new WilberCliError(
      "Media credentials already exist on this device. Re-run with --force to replace them.",
      { code: "credentials_already_exist" },
    );
  }

  const installed = [];
  const mediaValues = {};
  if (accounts.includes("opus")) {
    const value = payload.accounts.opus?.OPUS_API_KEY;
    if (typeof value !== "string" || !value) throw new WilberCliError("The Opus credential was invalid.");
    mediaValues.OPUS_API_KEY = value;
    installed.push("opus");
  }
  if (accounts.includes("descript")) {
    const value = payload.accounts.descript?.DESCRIPT_API_TOKEN;
    if (typeof value !== "string" || !value) throw new WilberCliError("The Descript credential was invalid.");
    mediaValues.DESCRIPT_API_TOKEN = value;
    installed.push("descript");
  }
  if (Object.keys(mediaValues).length) {
    await writePrivateJson(mediaJsonPath, { version: 1, accounts: mediaValues });
    await mkdir(mediaConfigDirectory(), { recursive: true, mode: 0o700 });
    await writeFile(
      mediaEnvPath,
      `${Object.entries(mediaValues).map(([key, value]) => `${key}=${shellQuote(value)}`).join("\n")}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await chmod(mediaEnvPath, 0o600);
  }
  if (accounts.includes("youtube")) {
    const youtube = payload.accounts.youtube;
    if (!youtube?.clientSecret || !youtube?.token) {
      throw new WilberCliError("The YouTube credential package was invalid.");
    }
    await writePrivateJson(youtubeClientPath, youtube.clientSecret);
    await writePrivateJson(youtubeTokenPath, youtube.token);
    installed.push("youtube");
  }
  return {
    accounts: installed,
    mediaEnvironment: Object.keys(mediaValues).length ? mediaEnvPath : null,
    youtubeDirectory: accounts.includes("youtube") ? youtubeConfigDirectory() : null,
  };
}

async function readHidden(promptText) {
  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    const output = process.stderr;
    let value = "";
    output.write(promptText);
    input.setRawMode(true);
    input.resume();
    input.setEncoding("utf8");
    const cleanup = () => {
      input.setRawMode(false);
      input.pause();
      input.removeListener("data", onData);
    };
    const onData = (character) => {
      if (character === "\u0003") {
        cleanup();
        output.write("\n");
        reject(new WilberCliError("Authentication cancelled", { code: "cancelled" }));
        return;
      }
      if (character === "\r" || character === "\n") {
        cleanup();
        output.write("\n");
        resolve(value.trim());
        return;
      }
      if (character === "\u007f") {
        value = value.slice(0, -1);
        return;
      }
      value += character;
    };
    input.on("data", onData);
  });
}

function parseStoredCredential(value) {
  if (!value) return null;
  if (typeof value === "string") {
    if (value.startsWith("wb_live_")) {
      return { kind: "personal_token", accessToken: value };
    }
    try {
      return parseStoredCredential(JSON.parse(value));
    } catch {
      return null;
    }
  }
  if (typeof value !== "object") return null;
  if (value.kind === "scoped" && /^wb_agent_[A-Za-z0-9_-]{43,128}$/.test(value.accessToken || "") &&
      ["founder", "captain"].includes(value.audience) && typeof value.endpoint === "string" && Number.isFinite(Date.parse(value.expiresAt))) return value;
  if (typeof value.token === "string") {
    return { kind: "personal_token", accessToken: value.token };
  }
  if (
    value.kind === "oauth" &&
    typeof value.accessToken === "string" &&
    typeof value.refreshToken === "string" &&
    typeof value.clientId === "string" &&
    typeof value.tokenEndpoint === "string"
  ) {
    return value;
  }
  return null;
}

function encryptCredential(serialized, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(serialized, "utf8")),
    cipher.final(),
  ]);
  return {
    version: 1,
    algorithm: "AES-256-GCM",
    nonce: nonce.toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
    authTag: cipher.getAuthTag().toString("base64url"),
  };
}

function readEncryptedCredential(keychainValue) {
  try {
    const encodedKey = keychainValue.slice(KEYCHAIN_KEY_PREFIX.length);
    const key = Buffer.from(encodedKey, "base64url");
    if (key.length !== 32) return null;
    const envelope = JSON.parse(readFileSync(encryptedCredentialPath(), "utf8"));
    if (envelope.version !== 1 || envelope.algorithm !== "AES-256-GCM") return null;
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(envelope.nonce, "base64url"),
    );
    decipher.setAuthTag(Buffer.from(envelope.authTag, "base64url"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");
    return parseStoredCredential(plaintext);
  } catch {
    return null;
  }
}

function inspectMacKeychainCredential() {
  if (process.platform !== "darwin" || process.env.WILBER_DISABLE_KEYCHAIN === "1") {
    return { credential: null, state: "unavailable" };
  }
  const result = spawnSync(
    "security",
    ["find-generic-password", "-a", keychainAccount(), "-s", keychainService(), "-w"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (result.status === 44) return { credential: null, state: "missing" };
  if (result.status !== 0) return { credential: null, state: "unreadable" };
  const raw = result.stdout.trim();
  if (!raw) return { credential: null, state: "empty" };
  const credential = raw.startsWith(KEYCHAIN_KEY_PREFIX)
    ? readEncryptedCredential(raw)
    : parseStoredCredential(raw);
  return credential
    ? { credential, state: "ready" }
    : { credential: null, state: "invalid" };
}

function readMacKeychainCredential() {
  return inspectMacKeychainCredential().credential;
}

async function readFileCredential() {
  try {
    const value = JSON.parse(await readFile(credentialPath(), "utf8"));
    return parseStoredCredential(value);
  } catch {
    return null;
  }
}

function credentialsMatch(expected, actual) {
  if (!expected || !actual || expected.kind !== actual.kind) return false;
  if (expected.accessToken !== actual.accessToken) return false;
  if (expected.kind === "scoped") return expected.refreshToken === actual.refreshToken &&
    expected.refreshExpiresAt === actual.refreshExpiresAt && expected.expiresAt === actual.expiresAt &&
    expected.connectionId === actual.connectionId && expected.audience === actual.audience && expected.endpoint === actual.endpoint &&
    JSON.stringify(expected.pendingRenewal || null) === JSON.stringify(actual.pendingRenewal || null);
  if (expected.kind !== "oauth") return true;
  return (
    expected.authSessionId === actual.authSessionId &&
    expected.refreshToken === actual.refreshToken &&
    expected.clientId === actual.clientId &&
    expected.tokenEndpoint === actual.tokenEndpoint
  );
}

function deleteMacKeychainCredential() {
  if (process.platform !== "darwin" || process.env.WILBER_DISABLE_KEYCHAIN === "1") return;
  spawnSync(
    "security",
    ["delete-generic-password", "-a", keychainAccount(), "-s", keychainService()],
    { stdio: "ignore" },
  );
}

async function writeMacKeychainSecret(secret) {
  if (
    process.platform !== "darwin" ||
    process.env.WILBER_DISABLE_KEYCHAIN === "1" ||
    !existsSync("/usr/bin/expect")
  ) {
    return false;
  }
  const expectScript = `
set timeout 30
gets stdin secret
log_user 0
spawn /usr/bin/security add-generic-password -U -a {${keychainAccount()}} -s {${keychainService()}} -l {Wilber Agent Access} -w
expect {
  -re {password data.*:} { send -- "$secret\\r"; exp_continue }
  -re {retype password.*:} { send -- "$secret\\r"; exp_continue }
  eof { catch wait result; exit [lindex $result 3] }
  timeout { exit 124 }
}
`;
  const status = await new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/expect", ["-c", expectScript], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stderr }));
    child.stdin.end(`${secret}\n`);
  });
  return status.code === 0;
}

async function writeMacKeychainCredential(serialized) {
  if (process.platform !== "darwin" || process.env.WILBER_DISABLE_KEYCHAIN === "1") return false;
  const existing = spawnSync("security", ["find-generic-password", "-a", keychainAccount(), "-s", keychainService(), "-w"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (existing.status !== 0 && existing.status !== 44) return false;
  const raw = existing.status === 0 ? existing.stdout.trim() : "";
  const reuseKey = raw.startsWith(KEYCHAIN_KEY_PREFIX);
  const key = reuseKey ? Buffer.from(raw.slice(KEYCHAIN_KEY_PREFIX.length), "base64url") : randomBytes(32);
  if (key.length !== 32) return false;
  const keychainValue = `${KEYCHAIN_KEY_PREFIX}${key.toString("base64url")}`;
  // Keep the encryption key stable while atomically replacing ciphertext. A
  // process dying between key rotation and replacement must not lose renewal.
  if (!reuseKey) {
    const previous = parseStoredCredential(raw);
    if (previous) {
      await mkdir(configDirectory(), { recursive: true, mode: 0o700 });
      const backup = `${credentialPath()}.${randomUUID()}.tmp`;
      try {
        await writeFile(backup, JSON.stringify(previous), { mode: 0o600 });
        await rename(backup, credentialPath());
      } finally { await rm(backup, { force: true }); }
    }
    if (!(await writeMacKeychainSecret(keychainValue))) return false;
  }
  const keychainReadback = spawnSync(
    "security",
    ["find-generic-password", "-a", keychainAccount(), "-s", keychainService(), "-w"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  if (keychainReadback.status !== 0 || keychainReadback.stdout.trim() !== keychainValue) {
    return false;
  }
  const destination = encryptedCredentialPath();
  const temporary = `${destination}.${process.pid}.tmp`;
  try {
    await mkdir(configDirectory(), { recursive: true, mode: 0o700 });
    await writeFile(
      temporary,
      `${JSON.stringify(encryptCredential(serialized, key), null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    await chmod(temporary, 0o600);
    await rename(temporary, destination);
    await chmod(destination, 0o600);
    return true;
  } catch {
    return false;
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function persistCredential(credential) {
  const serialized = JSON.stringify(credential);
  const keychainWritten = await writeMacKeychainCredential(serialized);
  if (keychainWritten) {
    const inspected = inspectMacKeychainCredential();
    const stored = inspected.credential;
    if (process.env.WILBER_DEBUG === "1") {
      process.stderr.write(
        `Wilber Keychain write state: ${inspected.state}; verified: ${credentialsMatch(credential, stored)}\n`,
      );
    }
    if (credentialsMatch(credential, stored)) {
      await rm(credentialPath(), { force: true });
      return "macOS Keychain";
    }
  } else if (process.env.WILBER_DEBUG === "1" && process.platform === "darwin") {
    process.stderr.write("Wilber Keychain write did not complete; using the protected file store.\n");
  }
  await mkdir(configDirectory(), { recursive: true, mode: 0o700 });
  const temporary = `${credentialPath()}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(credential, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, credentialPath());
    await chmod(credentialPath(), 0o600);
  } finally { await rm(temporary, { force: true }); }
  if (process.platform === "darwin" && process.env.WILBER_DISABLE_KEYCHAIN !== "1") {
    deleteMacKeychainCredential();
  }
  await rm(encryptedCredentialPath(), { force: true });
  return credentialPath();
}

async function readCurrentCredential() {
  return inspectMacKeychainCredential().credential || await readFileCredential();
}

async function saveCredential(credential, expected = null) {
  return withCredentialLock(configDirectory(), async () => {
    if (expected && !credentialsMatch(expected, await readCurrentCredential())) {
      throw new WilberCliError("Your Wilber connection changed. Continue with the current connection.", { code: "connection_changed" });
    }
    return persistCredential(credential);
  });
}

async function refreshOauthCredential(credential) {
  const response = await fetch(credential.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: credential.refreshToken,
      client_id: credential.clientId,
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.access_token !== "string") {
    throw new WilberCliError(
      "Your Wilber authorization has expired. Run `wilber auth login` to reconnect.",
      { code: "oauth_refresh_failed", status: response.status },
    );
  }
  const refreshed = {
    ...credential,
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : credential.refreshToken,
    expiresAt: Date.now() + Number(body.expires_in || 3600) * 1000,
    scope: typeof body.scope === "string" ? body.scope : credential.scope,
  };
  await saveCredential(refreshed, credential);
  return refreshed;
}

export async function resolveToken({ forceRefresh = false, rejectedToken = null, expectedConnection = null } = {}) {
  if (process.env.WILBER_ACCESS_TOKEN) {
    return { token: process.env.WILBER_ACCESS_TOKEN.trim(), source: "environment", kind: "personal_token" };
  }
  const keychain = inspectMacKeychainCredential();
  let credential = keychain.credential;
  let source = "macOS Keychain";
  if (!credential) {
    credential = await readFileCredential();
    source = credentialPath();
  }
  if (credential) {
    // A local login identity survives token rotation but changes on explicit
    // sign-in. Upgrade existing OAuth records under the same mutation lock.
    if (credential.kind === "oauth" && !credential.authSessionId) {
      credential = await withCredentialLock(configDirectory(), async () => {
        const current = await readCurrentCredential();
        if (current?.authSessionId && credentialsMatch({ ...credential, authSessionId: current.authSessionId }, current)) return current;
        if (!credentialsMatch(credential, current)) {
          throw new WilberCliError("Your Wilber connection changed. Try again with the current account.", { code: "connection_changed" });
        }
        const upgraded = { ...current, authSessionId: randomUUID() };
        await persistCredential(upgraded);
        return upgraded;
      });
    }
    if (expectedConnection && (credential.kind !== expectedConnection.kind ||
        (credential.kind === "scoped" && (credential.connectionId !== expectedConnection.connectionId || credential.audience !== expectedConnection.audience)) ||
        (credential.kind === "oauth" && (credential.authSessionId !== expectedConnection.authSessionId || credential.clientId !== expectedConnection.clientId || credential.tokenEndpoint !== expectedConnection.tokenEndpoint)))) {
      throw new WilberCliError("Your Wilber connection changed. Continue in a fresh task with the current account.", { code: "connection_changed" });
    }
    if (rejectedToken && credential.accessToken !== rejectedToken) forceRefresh = false;
    if (credential.kind === "scoped" && credential.endpoint !== endpoint()) {
      throw new WilberCliError("This connection belongs to a different Wilber endpoint. Reconnect for the selected endpoint.", {code:"connection_resource_mismatch"});
    }
    if (credential.kind === "scoped") {
      try {
        credential = await renewScopedCredential({ credential, directory: configDirectory(), endpoint: endpoint(), forceRefresh,
          readCredential: readCurrentCredential, saveCredential: persistCredential });
      } catch (error) {
        throw new WilberCliError(error.message, { code: error.code || "connection_renewal_failed", status: error.status });
      }
    }
    if (
      credential.kind === "oauth" &&
      (forceRefresh || !credential.expiresAt || credential.expiresAt <= Date.now() + 60_000)
    ) {
      credential = await refreshOauthCredential(credential);
    }
    return { token: credential.accessToken, source, kind: credential.kind, audience: credential.audience,
      connectionId: credential.connectionId, authSessionId: credential.authSessionId, clientId: credential.clientId, tokenEndpoint: credential.tokenEndpoint };
  }
  if (keychain.state === "empty" || keychain.state === "invalid") {
    throw new WilberCliError(
      "Wilber found an incomplete macOS Keychain authorization. Run `wilber auth login` once to repair it.",
      { code: "keychain_credential_invalid" },
    );
  }
  if (keychain.state === "unreadable") {
    throw new WilberCliError(
      "Wilber could not read its macOS Keychain authorization. Unlock Keychain Access and try again.",
      { code: "keychain_credential_unreadable" },
    );
  }
  throw new WilberCliError(
    "Wilber is not connected. Run `wilber auth login --audience founder` for a portfolio founder, `wilber auth login --audience captain` for a Captain, or `wilber auth login` for a team member.",
    { code: "not_authenticated" },
  );
}

async function saveToken(token) {
  if (!/^wb_live_[A-Za-z0-9_-]{20,}$/.test(token)) {
    throw new WilberCliError("That does not look like a Wilber access token.", {
      code: "invalid_token_format",
    });
  }
  return saveCredential({ kind: "personal_token", token, accessToken: token, endpoint: endpoint() });
}

function protectedResourceMetadataUrl() {
  if (process.env.WILBER_OAUTH_PROTECTED_RESOURCE_URL) {
    return process.env.WILBER_OAUTH_PROTECTED_RESOURCE_URL;
  }
  const target = new URL(endpoint());
  return `${target.origin}/.well-known/oauth-protected-resource${target.pathname}`;
}

async function fetchJson(url, init, label) {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new WilberCliError(`${label} failed (${response.status}).`, {
      code: "oauth_discovery_failed",
      status: response.status,
    });
  }
  return body;
}

async function discoverOauth() {
  const resource = await fetchJson(
    protectedResourceMetadataUrl(),
    { headers: { Accept: "application/json" } },
    "Wilber OAuth discovery",
  );
  const issuer = resource?.authorization_servers?.[0];
  if (typeof issuer !== "string") {
    throw new WilberCliError("Wilber did not advertise an OAuth authorization server.");
  }
  const metadata = await fetchJson(
    `${issuer.replace(/\/$/, "")}/.well-known/oauth-authorization-server`,
    { headers: { Accept: "application/json" } },
    "Wilber authorization discovery",
  );
  for (const field of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) {
    if (typeof metadata[field] !== "string") {
      throw new WilberCliError(`Wilber OAuth metadata is missing ${field}.`);
    }
  }
  return { resource, metadata };
}

function openBrowser(url) {
  if (process.env.WILBER_DISABLE_BROWSER_OPEN === "1") return false;
  const command = process.platform === "darwin"
    ? ["open", [url]]
    : process.platform === "win32"
      ? ["cmd.exe", ["/c", "start", "", url]]
      : ["xdg-open", [url]];
  const result = spawnSync(command[0], command[1], { stdio: "ignore" });
  return result.status === 0;
}

async function beginLoopbackCallback(state) {
  let settle;
  const result = new Promise((resolve, reject) => { settle = { resolve, reject }; });
  const server = createServer((request, response) => {
    const callback = new URL(request.url || "/", "http://127.0.0.1");
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.setHeader("Cache-Control", "no-store");
    if (callback.pathname !== "/callback") {
      response.statusCode = 404;
      response.end("Not found");
      return;
    }
    if (callback.searchParams.get("state") !== state) {
      response.statusCode = 400;
      response.end("Wilber authorization could not be verified. You can close this window.");
      settle.reject(new WilberCliError("OAuth state verification failed.", { code: "oauth_state_mismatch" }));
      return;
    }
    const oauthError = callback.searchParams.get("error");
    const code = callback.searchParams.get("code");
    if (oauthError || !code) {
      response.statusCode = 400;
      response.end("Wilber authorization was not completed. You can close this window.");
      settle.reject(new WilberCliError(
        callback.searchParams.get("error_description") || "Wilber authorization was cancelled.",
        { code: oauthError || "oauth_cancelled" },
      ));
      return;
    }
    response.end("<!doctype html><html><body style=\"font-family:system-ui;padding:48px;color:#111827\"><h1 style=\"font-size:22px\">Wilber is connected</h1><p>You can close this window and return to your agent.</p></body></html>");
    settle.resolve(code);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const redirectUri = `http://127.0.0.1:${address.port}/callback`;
  const timeout = setTimeout(() => {
    settle.reject(new WilberCliError("Wilber authorization timed out. Run `wilber auth login` to try again.", {
      code: "oauth_timeout",
    }));
  }, Number(process.env.WILBER_OAUTH_TIMEOUT_MS || 300_000));
  let closed = false;
  const close = () => {
    clearTimeout(timeout);
    if (closed) return;
    closed = true;
    if (server.listening) server.close();
  };
  return {
    redirectUri,
    wait: () => result.finally(close),
    close,
  };
}

async function browserOauthLogin({ noBrowser = false } = {}) {
  const { resource, metadata } = await discoverOauth();
  const state = randomBytes(24).toString("base64url");
  const codeVerifier = randomBytes(48).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const callback = await beginLoopbackCallback(state);
  try {
    const registration = await fetchJson(
      metadata.registration_endpoint,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          client_name: `Wilber CLI ${VERSION}`,
          client_uri: "https://app.wilbe.com/profile?tab=ai-access",
          redirect_uris: [callback.redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          application_type: "native",
          scope: (resource.scopes_supported || ["email"]).join(" "),
        }),
      },
      "Wilber client registration",
    );
    if (typeof registration.client_id !== "string") {
      throw new WilberCliError("Wilber did not return a client ID.");
    }
    const authorizationUrl = new URL(metadata.authorization_endpoint);
    authorizationUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: registration.client_id,
      redirect_uri: callback.redirectUri,
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      scope: (resource.scopes_supported || ["email"]).join(" "),
    }).toString();
    line("Opening Wilbe to authorize this device...");
    if (noBrowser || !openBrowser(authorizationUrl.toString())) {
      line(`Open this URL in your browser:\n${authorizationUrl}`);
    }
    const code = await callback.wait();
    const tokenResponse = await fetch(metadata.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: registration.client_id,
        redirect_uri: callback.redirectUri,
        code_verifier: codeVerifier,
      }),
    });
    const tokens = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || typeof tokens.access_token !== "string" || typeof tokens.refresh_token !== "string") {
      throw new WilberCliError("Wilber could not complete the browser authorization.", {
        code: "oauth_token_exchange_failed",
        status: tokenResponse.status,
      });
    }
    const credential = {
      kind: "oauth",
      authSessionId: randomUUID(),
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: Date.now() + Number(tokens.expires_in || 3600) * 1000,
      clientId: registration.client_id,
      tokenEndpoint: metadata.token_endpoint,
      issuer: metadata.issuer,
      scope: tokens.scope || (resource.scopes_supported || ["email"]).join(" "),
      endpoint: endpoint(),
    };
    const profile = await callTool("wilber_access_get", {}, credential.accessToken);
    const storedIn = await saveCredential(credential);
    return { profile, storedIn };
  } catch (error) {
    callback.close();
    throw error;
  }
}

export async function browserScopedLogin(audience) {
  if (!["founder", "captain"].includes(audience)) throw new WilberCliError("Choose --audience founder or --audience captain.");
  const resource = new URL(endpoint());
  if (resource.protocol !== "https:" && !(resource.protocol === "http:" && ["localhost","127.0.0.1","[::1]"].includes(resource.hostname))) {
    throw new WilberCliError("Wilber connections require HTTPS.");
  }
  const apiUrl = new URL("/api/wilber/agent-connection", resource.origin);
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const request = await fetchJson(apiUrl, {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"start",audience,label:`${detectClientHost()} on ${os.hostname()}`.slice(0,100),code_challenge:challenge})}, "Starting the connection").catch((error) => {
    if (error instanceof WilberCliError) throw new WilberCliError(`The connection request could not start. Run wilber auth login --audience ${audience} to try again.`, { code: error.code, status: error.status });
    throw error;
  });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request.request_id || "")) throw new WilberCliError("Wilber returned an invalid connection request.");
  const approval = new URL("/agent-access", resource.origin);
  approval.searchParams.set("request",request.request_id);
  line("Wilbe sign-in will open. Sign in with your own account and review this connection.");
  line(approval.toString());
  openBrowser(approval.toString());
  line("Waiting for your approval in Wilbe. Keep this task running; the connection will complete automatically.");
  const deadline = Date.now() + Math.min(Number(process.env.WILBER_OAUTH_TIMEOUT_MS || 600000),600000);
  while (Date.now() < deadline) {
    const result = await fetchJson(apiUrl,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"exchange",request_id:request.request_id,code_verifier:verifier})},"Completing the connection").catch((error) => {
      if (error instanceof WilberCliError) throw new WilberCliError(`This connection request could not be approved or has expired. Run wilber auth login --audience ${audience} to start again. If Wilbe says this account is not eligible, contact Wilbe.`, { code: error.code, status: error.status });
      throw error;
    });
    if (result.status === "pending") { await sleep(1500); continue; }
    if (!/^wb_agent_[A-Za-z0-9_-]{43,128}$/.test(result.access_token || "") || result.audience !== audience || !Number.isFinite(Date.parse(result.expires_at))) {
      throw new WilberCliError(`The connection was not approved or has expired. Run wilber auth login --audience ${audience} to start again.`);
    }
    // Readback before storage proves the server recognizes this exact scope.
    const profile = await callTool("wilber_access_get",{},result.access_token);
    const storedIn = await saveCredential({kind:"scoped",accessToken:result.access_token,audience,connectionId:result.connection_id,expiresAt:result.expires_at,endpoint:endpoint()});
    return {profile,storedIn};
  }
  throw new WilberCliError(`Connection approval timed out. Run wilber auth login --audience ${audience} to start a new connection request.`,{code:"connection_timeout"});
}

async function deleteStoredToken() {
  await withCredentialLock(configDirectory(), async () => {
    deleteMacKeychainCredential();
    await Promise.all([
      rm(credentialPath(), { force: true }),
      rm(encryptedCredentialPath(), { force: true }),
    ]);
  });
}

function requestFailure(status, body, auth) {
  if (status === 401 && auth.kind === "scoped") {
    return new WilberCliError(`Your Wilber connection is no longer active. Run wilber auth login --audience ${auth.audience} to reconnect.`, { code: "not_authenticated", status });
  }
  if (status === 401) {
    return new WilberCliError("Wilber could not authenticate this connection. Run wilber auth login --audience founder for a portfolio founder, wilber auth login --audience captain for a Captain, or wilber auth login for a team member.", { code: "not_authenticated", status });
  }
  const buildDenials={
    build_file_write_required:"Changing Build attachments also requires file-write access. Check the permissions approved in Profile Settings > AI access; task editing alone does not grant it.",
    build_start_required:"Start your Build programme in the platform before editing tasks. This connection cannot enrol you or send reminders automatically.",
    build_task_locked:"This Build task is locked. Open the platform to check its current availability. Do not retry or bypass the lock.",
    public_sharing_approval_required:"This task is in a public data room. Explain that the material will be visible there and obtain the member's approval before adding --acknowledge-public-sharing or acknowledge_public_sharing: true.",
    upload_expired:"This upload reservation expired before attachment. Check its status and the current task, then prepare a new authorised upload with a fresh revision and request key."
  };
  if (status === 403 && buildDenials[body?.error]) return new WilberCliError(buildDenials[body.error],{code:body.error,status});
  if (status === 400 && body?.error === "invalid_request") return new WilberCliError("Check the operation fields, task targets, declared value types and current edit context. Do not retry unchanged invalid arguments or invent missing facts.",{code:"invalid_request",status});
  if (status === 413) return new WilberCliError("The file exceeds the task or platform size limit. Check the target's upload rules and use a smaller authorised file.",{code:"file_too_large",status});
  if (status === 403) {
    return new WilberCliError("This connection cannot perform that operation with its current permissions. Check the access approved in Profile Settings > AI access. Reconnecting does not grant additional permissions.", { code: "insufficient_scope", status });
  }
  if (status === 409 && body?.error === "revision_conflict") {
    return new WilberCliError("Your Build work changed. Read the task again, compare the current answer with your intended change, and reconcile it with the member. Use the new revision and a new request key only for the revised action; never overwrite newer work.", {code:"revision_conflict",status});
  }
  if (status === 409 && body?.error === "upload_pending") {
    return new WilberCliError("The file has not been attached. Resume the same upload with the original file and request ID, then check the saved receipt.", {code:"upload_pending",status});
  }
  if (status === 409) {
    return new WilberCliError("This request key was already used with different content. Retry an uncertain submission with its original key and unchanged content. Use a new key only for a deliberately new submission.", { code: "idempotency_conflict", status });
  }
  if (status >= 500) {
    return new WilberCliError("Wilber could not confirm this operation. Preserve the same request key and unchanged content before retrying.", { code: "service_unavailable", status });
  }
  // Team CLI errors retain the established server's sanitized guidance.
  return new WilberCliError(
    body?.error?.message || body?.message || (typeof body?.error === "string" ? body.error : null) || `Wilber request failed (${status}).`,
    { code: body?.code || "http_error", status },
  );
}

function proxyError(message, code, text) {
  return { jsonrpc: "2.0", id: message.id, error: { code, message: text } };
}

async function rpcRequest(method, params = {}, suppliedToken = null, options = {}) {
  async function execute(token) {
    return fetch(endpoint(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        ...(method === "tools/call" && params.name ? { "Mcp-Name": params.name } : {}),
        ...clientHeaders("cli", options.operation),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params }),
    });
  }
  const initial = suppliedToken ? { token: suppliedToken, kind: "supplied" } : await resolveToken();
  let response = await execute(initial.token);
  if (response.status === 401 && !suppliedToken && ["oauth", "scoped"].includes(initial.kind)) {
    const refreshed = await resolveToken({ forceRefresh: true, rejectedToken: initial.token, expectedConnection: initial });
    if (refreshed.token !== initial.token) response = await execute(refreshed.token);
  }
  rememberLatestVersion(response);
  const bodyText = await response.text();
  let body = null;
  try {
    body = bodyText ? JSON.parse(bodyText) : null;
  } catch {
    throw new WilberCliError(`Wilber returned an unreadable response (${response.status}).`, {
      code: "invalid_response",
      status: response.status,
    });
  }
  if (!response.ok) {
    throw requestFailure(response.status, body, initial);
  }
  if (body?.error) {
    throw new WilberCliError(body.error.message || "Wilber tool failed.", {
      code: String(body.error.code || "rpc_error"),
    });
  }
  return body?.result;
}

export async function callTool(name, argumentsValue = {}, suppliedToken = null, options = {}) {
  const result = await rpcRequest(
    "tools/call",
    { name, arguments: argumentsValue },
    suppliedToken,
    options,
  );
  if (result?.isError) {
    throw new WilberCliError(result?.content?.[0]?.text || `${name} failed.`);
  }
  if (result?.structuredContent !== undefined) return result.structuredContent;
  const textContent = result?.content?.find((item) => item.type === "text")?.text;
  if (!textContent) return null;
  try {
    return JSON.parse(textContent);
  } catch {
    return textContent;
  }
}

async function handleTools(action, args, flags) {
  if (action === "list" && args.length === 0) {
    jsonOutput(await rpcRequest("tools/list"));
    return;
  }
  if (action !== "call" || args.length !== 1 || !/^wilber_[a-z0-9_]+$/.test(args[0])) {
    throw new WilberCliError("Usage: wilber tools list | wilber tools call <name> [--arguments-file <json-file>]");
  }
  const name = args[0];
  // Use the existing device-private workflows for secret and file handoffs.
  if (name.startsWith("wilber_media_credentials_") || name === "wilber_account_export" ||
      ["wilber_build_file_prepare", "wilber_build_material_prepare", "wilber_community_file_prepare", "wilber_community_forum_file_prepare"].includes(name)) {
    throw new WilberCliError("Use Wilber's dedicated media credentials, account export, or file upload command for this private handoff.");
  }
  let input = {};
  if (flags["arguments-file"] !== undefined) {
    if (typeof flags["arguments-file"] !== "string") throw new WilberCliError("Supply a local JSON file with --arguments-file.");
    try {
      input = JSON.parse(await readFile(flags["arguments-file"], "utf8"));
    } catch {
      throw new WilberCliError("Could not read the tool arguments JSON file.");
    }
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new WilberCliError("Tool arguments must be a JSON object.");
    }
  }
  const connection = await resolveToken();
  const listed = await rpcRequest("tools/list", {}, connection.token);
  if (!listed?.tools?.some((tool) => tool.name === name)) {
    throw new WilberCliError("The current Wilber connection does not list that tool.", { code: "tool_unavailable" });
  }
  // Keep discovery and invocation on the same credential. A concurrent login
  // on the shared computer must not substitute a different user's connection.
  jsonOutput(await callTool(name, input, connection.token));
}

async function listWorkflows() {
  return callTool("wilber_workflows_list");
}

function workflowCandidates(listing) {
  return [
    ...(listing.templates || []).map((workflow) => ({ ...workflow, kind: "template" })),
    ...(listing.drafts || []).map((workflow) => ({ ...workflow, kind: "draft" })),
  ];
}

async function resolveWorkflow(selector) {
  const listing = await listWorkflows();
  const normalized = selector.toLowerCase();
  const exact = workflowCandidates(listing).filter((workflow) =>
    [workflow.id, workflow.workflow_key, workflow.name]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase() === normalized),
  );
  if (exact.length === 1) return exact[0];
  const partial = workflowCandidates(listing).filter((workflow) =>
    [workflow.workflow_key, workflow.name]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(normalized)),
  );
  if (partial.length === 1) return partial[0];
  if (exact.length + partial.length > 1) {
    throw new WilberCliError(`Workflow selector is ambiguous: ${selector}`);
  }
  throw new WilberCliError(`Workflow not found: ${selector}`, { code: "workflow_not_found" });
}

async function ensureOutputDirectory(outputPath, force) {
  if (existsSync(outputPath)) {
    const entries = await readdir(outputPath);
    if (entries.length && !force) {
      throw new WilberCliError(
        `Output directory is not empty: ${outputPath}. Choose another directory or pass --force.`,
        { code: "directory_not_empty" },
      );
    }
    if (entries.length && force) await rm(outputPath, { recursive: true, force: true });
  }
  await mkdir(outputPath, { recursive: true });
}

async function materializePackage(workflowId, outputPath, { force = false, draftId = null } = {}) {
  const exported = await callTool("wilber_workflows_export", { id: workflowId });
  await ensureOutputDirectory(outputPath, force);
  for (const file of exported.files || []) {
    const relativePath = safeRelativePath(file.path);
    const destination = path.join(outputPath, relativePath);
    await mkdir(path.dirname(destination), { recursive: true });
    const content =
      file.encoding === "utf8"
        ? Buffer.from(file.content || "", "utf8")
        : Buffer.from(file.contentBase64 || "", "base64");
    if (content.length !== file.sizeBytes || sha256(content) !== file.contentHash) {
      throw new WilberCliError(`Integrity check failed for ${relativePath}.`, {
        code: "integrity_error",
      });
    }
    await writeFile(destination, content);
  }
  const metadataDirectory = path.join(outputPath, META_DIRECTORY);
  await mkdir(metadataDirectory, { recursive: true });
  const metadata = {
    schemaVersion: 1,
    workflowId,
    draftId,
    type: exported.type,
    package: exported.package,
    exportedAt: new Date().toISOString(),
  };
  await writeFile(path.join(metadataDirectory, META_FILE), `${JSON.stringify(metadata, null, 2)}\n`);
  return { exported, metadata };
}

async function readWorkspaceMetadata(directory) {
  const absoluteDirectory = path.resolve(directory);
  let metadata;
  try {
    metadata = JSON.parse(await readFile(path.join(absoluteDirectory, META_DIRECTORY, META_FILE), "utf8"));
  } catch {
    throw new WilberCliError(
      `${absoluteDirectory} is not a Wilber workflow workspace. Fork a workflow first.`,
      { code: "not_workflow_workspace" },
    );
  }
  if (!metadata.draftId) {
    throw new WilberCliError("This is a read-only export. Use `wilber workflows fork` to create an editable draft.", {
      code: "read_only_export",
    });
  }
  return { absoluteDirectory, metadata };
}

async function walkFiles(root, current = root) {
  const files = [];
  for (const entry of await readdir(current, { withFileTypes: true })) {
    if (entry.name === META_DIRECTORY || entry.name === ".git" || entry.name === "node_modules") continue;
    const absolutePath = path.join(current, entry.name);
    if (entry.isSymbolicLink()) {
      throw new WilberCliError(`Symlinks are not supported in workflow packages: ${absolutePath}`);
    }
    if (entry.isDirectory()) files.push(...(await walkFiles(root, absolutePath)));
    else if (entry.isFile()) files.push(path.relative(root, absolutePath).split(path.sep).join("/"));
  }
  return files.sort();
}

function isTextFile(filePath, buffer) {
  if (buffer.includes(0)) return false;
  if (TEXT_EXTENSIONS.has(path.extname(filePath).toLowerCase())) return true;
  return Buffer.from(buffer.toString("utf8"), "utf8").equals(buffer);
}

async function syncWorkspace(directory) {
  const { absoluteDirectory, metadata } = await readWorkspaceMetadata(directory);
  const remote = await callTool("wilber_workflows_list_files", { id: metadata.draftId });
  const remoteByPath = new Map((remote.files || []).map((file) => [file.path, file]));
  const localPaths = await walkFiles(absoluteDirectory);
  const localSet = new Set(localPaths);
  const changes = [];

  for (const relativePath of localPaths) {
    safeRelativePath(relativePath);
    const content = await readFile(path.join(absoluteDirectory, relativePath));
    const contentHash = sha256(content);
    if (remoteByPath.get(relativePath)?.contentHash === contentHash) continue;
    if (content.length > 80_000) {
      throw new WilberCliError(`${relativePath} exceeds Wilber's 80 KB per-file edit limit.`);
    }
    const text = isTextFile(relativePath, content);
    await callTool("wilber_workflows_write_file", {
      draftId: metadata.draftId,
      path: relativePath,
      ...(text ? { content: content.toString("utf8") } : { contentBase64: content.toString("base64") }),
      mediaType: remoteByPath.get(relativePath)?.mediaType || (text ? "text/plain" : "application/octet-stream"),
      changeSummary: `CLI sync: ${relativePath}`,
    });
    changes.push({ path: relativePath, action: remoteByPath.has(relativePath) ? "updated" : "added" });
  }

  for (const relativePath of [...remoteByPath.keys()].sort()) {
    if (localSet.has(relativePath)) continue;
    await callTool("wilber_workflows_write_file", {
      draftId: metadata.draftId,
      path: relativePath,
      delete: true,
      changeSummary: `CLI sync: removed ${relativePath}`,
    });
    changes.push({ path: relativePath, action: "deleted" });
  }

  metadata.lastSyncedAt = new Date().toISOString();
  await writeFile(
    path.join(absoluteDirectory, META_DIRECTORY, META_FILE),
    `${JSON.stringify(metadata, null, 2)}\n`,
  );
  return { absoluteDirectory, metadata, changes };
}

function printWorkflowList(listing) {
  const templates = listing.templates || [];
  const drafts = listing.drafts || [];
  line(`${templates.length} shared workflows`);
  for (const workflow of templates) {
    const sources = workflow.source_workflow_keys || [];
    const relationship =
      workflow.catalogue_kind === "subworkflow"
        ? `  [subflow of ${sources.join(", ")}]`
        : workflow.catalogue_kind === "composite"
          ? `  [composed from ${sources.join(", ")}]`
          : "";
    line(`  ${workflow.workflow_key || workflow.id}  ${workflow.name}${relationship}`);
  }
  if (drafts.length) {
    line(`\n${drafts.length} private drafts`);
    for (const workflow of drafts) line(`  ${workflow.id}  ${workflow.name}  (${workflow.state})`);
  }
}

async function handleAuth(action, flags) {
  if (action === "login") {
    if (flags.audience && !["founder","captain"].includes(flags.audience)) throw new WilberCliError("Choose --audience founder or --audience captain.");
    if (flags.token) {
      throw new WilberCliError("Do not pass access tokens as command-line arguments. Run `wilber auth login` for browser authorization.");
    }
    if (flags.manual === true) {
      if (detectClientHost() === "grok-bot") throw new WilberCliError("Use Wilbe browser authorization on the Grok Bot cloud computer.");
      const token = await readHidden("Wilber personal access token: ");
      const profile = await callTool("wilber_access_get", {}, token);
      const storedIn = await saveToken(token);
      line(`Connected as ${profile.identity.displayName || profile.identity.email}.`);
      line(`Compatibility credential stored in ${storedIn}.`);
      return;
    }
    if (flags.force !== true) {
      try {
        const existing = await resolveToken();
        const profile = await callTool("wilber_access_get", {}, existing.token);
        if (flags.audience && profile.audience !== flags.audience) {
          throw new WilberCliError("This device already has a different connection. Run wilber auth logout before choosing another audience.", {code:"connection_audience_mismatch"});
        }
        line(`Already connected as ${profile.identity.displayName || profile.identity.email}.`);
        line("Run `wilber auth logout` first if you need to authorize a different Wilbe account.");
        return;
      } catch (error) {
        if (
          !(error instanceof WilberCliError) ||
          !["not_authenticated", "oauth_refresh_failed"].includes(error.code) &&
            ![401, 403].includes(error.status)
        ) {
          throw error;
        }
      }
    }
    const { profile, storedIn } = flags.audience ? await browserScopedLogin(flags.audience) : await browserOauthLogin({ noBrowser: flags["no-browser"] === true });
    line(`Connected as ${profile.identity.displayName || profile.identity.email}.`);
    line(`Browser authorization stored in ${storedIn}.`);
    return;
  }
  if (action === "logout") {
    await deleteStoredToken();
    line("Wilber connection removed from this device.");
    return;
  }
  if (action === "status") {
    const auth = await resolveToken();
    const profile = await callTool("wilber_access_get");
    if (flags.json) jsonOutput({ connected: true, source: auth.source, profile });
    else {
      line(`Connected as ${profile.identity.displayName || profile.identity.email}.`);
      line(`Credential source: ${auth.source}.`);
    }
    return;
  }
  throw new WilberCliError("Usage: wilber auth <login|status|logout> (use `login --manual` only as a compatibility fallback)");
}

async function handleWorkflows(action, args, flags) {
  if (action === "list") {
    const listing = await listWorkflows();
    if (flags.json) jsonOutput(listing);
    else printWorkflowList(listing);
    return;
  }
  if (action === "inspect") {
    if (!args[0]) throw new WilberCliError("Usage: wilber workflows inspect <workflow>");
    const workflow = await resolveWorkflow(args[0]);
    const detail = await callTool("wilber_workflows_get", { id: workflow.id });
    const isComposite = detail.workflow.catalogue_kind === "composite";
    const files = isComposite
      ? null
      : await callTool("wilber_workflows_list_files", { id: workflow.id });
    if (flags.json) jsonOutput({ detail, files });
    else {
      line(detail.workflow.name);
      line(detail.workflow.summary || "");
      if (isComposite) {
        line(`Composition: ${(detail.workflow.source_workflow_keys || []).join(", ")}`);
        line("Fork or export the exact component workflow you want to adapt.");
      } else {
        line(`Source: ${files.package.sourceRepository}@${files.package.sourceCommit}`);
        line(`Package: ${files.package.packageHash} (${files.files.length} files)`);
        for (const file of files.files) line(`  ${file.path}  ${file.sizeBytes} bytes`);
      }
    }
    return;
  }
  if (action === "export") {
    if (!args[0]) throw new WilberCliError("Usage: wilber workflows export <workflow> --out <directory>");
    const workflow = await resolveWorkflow(args[0]);
    const outputPath = path.resolve(String(flags.out || workflow.workflow_key || workflow.name));
    const result = await materializePackage(workflow.id, outputPath, { force: flags.force === true });
    if (flags.json) jsonOutput({ outputPath, metadata: result.metadata });
    else line(`Exported ${result.exported.files.length} files to ${outputPath}.`);
    return;
  }
  if (action === "fork") {
    if (!args[0]) throw new WilberCliError("Usage: wilber workflows fork <workflow> --out <directory>");
    const workflow = await resolveWorkflow(args[0]);
    if (workflow.kind !== "template") throw new WilberCliError("Fork a shared workflow, not an existing draft.");
    const draft = await callTool("wilber_workflows_fork", {
      templateId: workflow.id,
      ...(flags.name ? { name: String(flags.name) } : {}),
      ...(flags.summary ? { summary: String(flags.summary) } : {}),
    });
    const outputPath = path.resolve(String(flags.out || `${workflow.workflow_key || "wilber-workflow"}-experiment`));
    const result = await materializePackage(draft.id, outputPath, {
      force: flags.force === true,
      draftId: draft.id,
    });
    if (flags.json) jsonOutput({ outputPath, draft, metadata: result.metadata });
    else {
      line(`Created a private no-effect draft and exported ${result.exported.files.length} files.`);
      line(`Workspace: ${outputPath}`);
    }
    return;
  }
  if (action === "validate") {
    if (!args[0]) throw new WilberCliError("Usage: wilber workflows validate <directory>");
    const synced = await syncWorkspace(args[0]);
    const validation = await callTool("wilber_workflows_validate", { draftId: synced.metadata.draftId });
    if (flags.json) jsonOutput({ changes: synced.changes, validation });
    else {
      line(`Synchronized ${synced.changes.length} file change${synced.changes.length === 1 ? "" : "s"}.`);
      line(validation.valid ? "Validation passed." : "Validation failed.");
      for (const error of validation.errors || []) line(`  ${error.path}: ${error.message}`);
    }
    if (!validation.valid) process.exitCode = 2;
    return;
  }
  if (action === "propose") {
    if (!args[0] || flags.yes !== true) {
      throw new WilberCliError("Proposal requires confirmation: wilber workflows propose <directory> --yes");
    }
    const synced = await syncWorkspace(args[0]);
    const validation = await callTool("wilber_workflows_validate", { draftId: synced.metadata.draftId });
    if (!validation.valid) {
      if (flags.json) jsonOutput({ changes: synced.changes, validation });
      throw new WilberCliError("Validation failed; the workflow was not proposed.");
    }
    const proposal = await callTool("wilber_workflows_propose", { draftId: synced.metadata.draftId });
    if (flags.json) jsonOutput({ changes: synced.changes, validation, proposal });
    else line("Proposal submitted for Jesse's review. The shared workflow and live systems are unchanged.");
    return;
  }
  throw new WilberCliError("Usage: wilber workflows <list|inspect|export|fork|validate|propose>");
}

async function handleDemand(action, args, flags) {
  const campaignPageInput = (campaignId) => ({
    campaignId,
    ...(flags.query ? { query: String(flags.query) } : {}),
    ...(flags.status ? { status: String(flags.status) } : {}),
    ...(flags.lane ? { lane: String(flags.lane) } : {}),
    ...(flags.channel ? { channel: String(flags.channel) } : {}),
    ...(flags.direction ? { direction: String(flags.direction) } : {}),
    ...(flags["event-type"] ? { eventType: String(flags["event-type"]) } : {}),
    ...(flags.limit ? { limit: Number(flags.limit) } : {}),
    ...(flags.offset ? { offset: Number(flags.offset) } : {}),
  });
  if (action === "campaigns") {
    const value = await callTool("wilber_demand_campaigns");
    jsonOutput(value);
    return;
  }
  if (action === "campaign") {
    if (!args[0]) throw new WilberCliError("Usage: wilber demand campaign <campaign-id>");
    jsonOutput(await callTool("wilber_demand_get_campaign", { campaignId: args[0] }));
    return;
  }
  if (action === "search") {
    const query = args.join(" ").trim();
    if (!query) throw new WilberCliError("Usage: wilber demand search <query>");
    const value = await callTool("wilber_demand_search_people", {
      query,
      ...(flags.campaign ? { campaignId: String(flags.campaign) } : {}),
      ...(flags.grade ? { grade: String(flags.grade) } : {}),
      ...(flags.limit ? { limit: Number(flags.limit) } : {}),
    });
    jsonOutput(value);
    return;
  }
  if (action === "person") {
    if (!args[0]) throw new WilberCliError("Usage: wilber demand person <id>");
    jsonOutput(await callTool("wilber_demand_get_person", { id: args[0] }));
    return;
  }
  if (action === "person-pipeline") {
    if (!args[0]) throw new WilberCliError("Usage: wilber demand person-pipeline <id>");
    jsonOutput(await callTool("wilber_demand_get_person_pipeline", { id: args[0] }));
    return;
  }
  if (action === "campaign-events") {
    if (!args[0]) throw new WilberCliError("Usage: wilber demand campaign-events <campaign-id>");
    jsonOutput(await callTool("wilber_demand_campaign_events", campaignPageInput(args[0])));
    return;
  }
  if (action === "source-routes") {
    if (!args[0]) throw new WilberCliError("Usage: wilber demand source-routes <campaign-id>");
    jsonOutput(await callTool("wilber_demand_source_routes", campaignPageInput(args[0])));
    return;
  }
  if (action === "institutional-routes") {
    if (!args[0]) throw new WilberCliError("Usage: wilber demand institutional-routes <campaign-id>");
    jsonOutput(await callTool("wilber_demand_institutional_routes", campaignPageInput(args[0])));
    return;
  }
  if (action === "institutional-route") {
    if (!args[0] || !args[1]) {
      throw new WilberCliError("Usage: wilber demand institutional-route <campaign-id> <route-id>");
    }
    jsonOutput(await callTool("wilber_demand_get_institutional_route", {
      campaignId: args[0],
      routeId: args[1],
    }));
    return;
  }
  throw new WilberCliError("Usage: wilber demand <campaigns|campaign|search|person|person-pipeline|campaign-events|source-routes|institutional-routes|institutional-route>");
}

async function handleRequest(action, args, flags) {
  if (action === "campaign-context") {
    const question = String(flags.question || args.join(" ")).trim();
    if (!question) {
      throw new WilberCliError(
        "Usage: wilber request campaign-context --question <question> [--campaign <id>]",
      );
    }
    const campaignIds = flags.campaign
      ? String(flags.campaign).split(",").map((value) => value.trim()).filter(Boolean)
      : [];
    jsonOutput(await callTool("wilber_campaign_context_request", {
      question,
      ...(campaignIds.length ? { campaignIds } : {}),
      ...(flags["client-request-id"] ? { clientRequestId: String(flags["client-request-id"]) } : {}),
    }));
    return;
  }
  if (action === "relationship-context") {
    const question = String(flags.question || "").trim();
    const subjects = String(flags.subjects || "")
      .split("|")
      .map((value) => value.trim())
      .filter(Boolean);
    if (!question || !subjects.length) {
      throw new WilberCliError(
        "Usage: wilber request relationship-context --question <question> --subjects <name|organisation|event> [--campaign <id>]",
      );
    }
    const campaignIds = flags.campaign
      ? String(flags.campaign).split(",").map((value) => value.trim()).filter(Boolean)
      : [];
    jsonOutput(await callTool("wilber_relationship_context_request", {
      question,
      subjects,
      ...(campaignIds.length ? { campaignIds } : {}),
      ...(flags["client-request-id"] ? { clientRequestId: String(flags["client-request-id"]) } : {}),
    }));
    return;
  }
  if (action === "admin-submit") {
    const workflow = String(flags.workflow || "");
    const objective = String(flags.objective || "");
    if (!workflow || !objective) {
      throw new WilberCliError(
        "Usage: wilber request admin-submit --workflow <key> --objective <objective> [--mode read_only|workflow_authorized]",
      );
    }
    const value = await callTool("wilber_admin_work_submit", {
      workflow,
      objective,
      ...(flags.mode ? { mode: String(flags.mode) } : {}),
      ...(flags.workspace ? { workspace: String(flags.workspace) } : {}),
      ...(flags["context-json"] ? { context: JSON.parse(String(flags["context-json"])) } : {}),
      ...(flags["client-request-id"] ? { clientRequestId: String(flags["client-request-id"]) } : {}),
    });
    jsonOutput(value);
    return;
  }
  if (action === "submit") {
    const capability = String(flags.capability || "");
    const objective = String(flags.objective || "");
    if (!capability || !objective) {
      throw new WilberCliError("Usage: wilber request submit --capability <type> --objective <objective>");
    }
    const value = await callTool("wilber_work_submit", {
      capability,
      objective,
      ...(flags["context-json"] ? { context: JSON.parse(String(flags["context-json"])) } : {}),
      ...(flags["workflow-draft"] ? { workflowDraftId: String(flags["workflow-draft"]) } : {}),
    });
    jsonOutput(value);
    return;
  }
  if (action === "status") {
    if (!args[0]) throw new WilberCliError("Usage: wilber request status <request-id>");
    jsonOutput(await callTool("wilber_work_status", { workId: args[0] }));
    return;
  }
  if (action === "continue") {
    const instruction = String(flags.instruction || "");
    const clientRequestId = String(flags["client-request-id"] || "");
    if (!args[0] || !instruction || !clientRequestId) {
      throw new WilberCliError(
        "Usage: wilber request continue <request-id> --instruction <text> --client-request-id <stable-id>",
      );
    }
    jsonOutput(await callTool("wilber_work_continue", {
      workId: args[0],
      instruction,
      clientRequestId,
      ...(flags["context-json"] ? { context: JSON.parse(String(flags["context-json"])) } : {}),
    }));
    return;
  }
  throw new WilberCliError("Usage: wilber request <campaign-context|relationship-context|submit|admin-submit|status|continue>");
}

async function handleMedia(action, args, flags) {
  if (action !== "credentials") {
    throw new WilberCliError("Usage: wilber media credentials <install|status>");
  }
  const operation = args[0];
  if (operation === "status") {
    const mediaJsonPath = path.join(mediaConfigDirectory(), "credentials.json");
    const youtubeTokenPath = path.join(youtubeConfigDirectory(), "token.json");
    const installed = [];
    if (existsSync(mediaJsonPath)) {
      try {
        const value = JSON.parse(await readFile(mediaJsonPath, "utf8"));
        if (value?.accounts?.OPUS_API_KEY) installed.push("opus");
        if (value?.accounts?.DESCRIPT_API_TOKEN) installed.push("descript");
      } catch {
        throw new WilberCliError("The local media credential file is unreadable.");
      }
    }
    if (existsSync(youtubeTokenPath)) installed.push("youtube");
    if (flags.json) {
      jsonOutput({ installed, mediaDirectory: mediaConfigDirectory(), youtubeDirectory: youtubeConfigDirectory() });
    } else if (installed.length) {
      line(`Media credentials installed: ${installed.join(", ")}.`);
      line(`Media configuration: ${mediaConfigDirectory()}`);
      if (installed.includes("youtube")) line(`YouTube configuration: ${youtubeConfigDirectory()}`);
    } else {
      line("No Wilber media credentials are installed on this device.");
    }
    return;
  }
  if (operation !== "install") {
    throw new WilberCliError("Usage: wilber media credentials <install|status>");
  }

  const accounts = parseMediaAccounts(flags.accounts);
  const timeoutSeconds = Number(flags.timeout || 120);
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds < 15 || timeoutSeconds > 900) {
    throw new WilberCliError("--timeout must be between 15 and 900 seconds.");
  }
  const recipient = generateKeyPairSync("x25519");
  const clientRequestId = randomUUID();
  const requested = await callTool("wilber_media_credentials_request", {
    accounts,
    deviceName: os.hostname(),
    publicKey: recipient.publicKey.export({ format: "jwk" }),
    clientRequestId,
  });
  const requestId = requested?.handoff?.id;
  if (!requestId) throw new WilberCliError("Wilber did not create a credential handoff.");
  if (!flags.json) line("Preparing approved media credentials for this device...");

  const deadline = Date.now() + timeoutSeconds * 1000;
  let status;
  while (Date.now() < deadline) {
    status = await callTool("wilber_media_credentials_status", { requestId, acknowledge: false });
    if (["ready", "blocked", "expired", "completed"].includes(status?.state)) break;
    await sleep(2000);
  }
  if (status?.state === "blocked" || status?.state === "expired") {
    throw new WilberCliError(status.status_summary || "Media credential setup was blocked.");
  }
  if (status?.state !== "ready" || !status.sealed_payload) {
    throw new WilberCliError(
      "Media credential setup is still pending. Re-run the command in a moment.",
      { code: "credential_handoff_timeout" },
    );
  }
  const payload = decryptMediaCredentialEnvelope({
    requestId,
    privateKey: recipient.privateKey,
    envelope: status.sealed_payload,
  });
  if (payload.requestId !== requestId || new Date(payload.expiresAt).getTime() <= Date.now()) {
    throw new WilberCliError("The media credential package was not valid for this request.");
  }
  const installed = await installMediaCredentials(payload, accounts, flags.force === true);
  await callTool("wilber_media_credentials_status", { requestId, acknowledge: true });
  if (flags.json) {
    jsonOutput({ installed: true, ...installed });
  } else {
    line(`Installed: ${installed.accounts.join(", ")}.`);
    if (installed.mediaEnvironment) {
      line(`Media environment: ${installed.mediaEnvironment}`);
      line(`Load it in a shell with: set -a; source ${installed.mediaEnvironment}; set +a`);
    }
    if (installed.youtubeDirectory) line(`YouTube configuration: ${installed.youtubeDirectory}`);
    line("Credential values were not printed or stored by Wilber.");
  }
}

async function doctor(flags) {
  const auth = await resolveToken();
  const [profile, tools] = await Promise.all([
    callTool("wilber_access_get", {}, null, { operation: "doctor" }),
    rpcRequest("tools/list", {}, null, { operation: "doctor" }),
  ]);
  const result = {
    ok: true,
    version: VERSION,
    endpoint: endpoint(),
    credentialSource: auth.source,
    credential: redactToken(auth.token),
    identity: profile.identity,
    role: profile.identity.role,
    permissions: profile.permissions,
    availableTools: tools?.tools?.length || 0,
    authority: profile.authority,
    latestVersion: latestClientVersion || VERSION,
    updateAvailable: isNewerVersion(latestClientVersion),
  };
  if (flags.json) jsonOutput(result);
  else {
    line("Wilber Agent Access is ready.");
    line(`Identity: ${result.identity.displayName || result.identity.email}`);
    line(`Role: ${result.role}`);
    line(`Endpoint: ${result.endpoint}`);
    line(`Credential: ${result.credentialSource}`);
    line(`Available tools: ${result.availableTools}`);
    if (result.updateAvailable) {
      line(`Update available: ${VERSION} -> ${result.latestVersion}. Ask your agent to update Wilber Agent Access.`);
    } else {
      line(`Version: ${VERSION} (current)`);
    }
    line(profile.audience ? "Submissions: limited to approved connection permissions" : "External effects: disabled");
  }
}

async function updateClient(flags) {
  await rpcRequest("tools/list", {}, null, { operation: "update_check" });
  const host = detectClientHost();
  const available = latestClientVersion || VERSION;
  if (!isNewerVersion(available)) {
    const result = { updated: false, currentVersion: VERSION, latestVersion: available };
    if (flags.json) jsonOutput(result);
    else line(`Wilber Agent Access ${VERSION} is current.`);
    return;
  }
  if (flags.check) {
    const result = { updated: false, updateAvailable: true, currentVersion: VERSION, latestVersion: available, host };
    if (flags.json) jsonOutput(result);
    else line(`Wilber Agent Access ${available} is available.`);
    return;
  }
  if (host === "grok-bot") {
    throw new WilberCliError(`Wilber Agent Access ${available} is available. Repeat the official Grok Bot release installer for that version to update the durable runtime. Keep your existing private connection.`, { code: "grok_bot_update_required" });
  }
  if (!host || host === "unknown") {
    throw new WilberCliError(
      "A Wilber update is available. Ask your Claude or Codex agent to update Wilber Agent Access from the Wilbe marketplace.",
      { code: "client_host_unknown" },
    );
  }
  const commands = host === "claude"
    ? [["claude", ["plugin", "update", "wilber-agent-access@wilbe"]]]
    : [
        ["codex", ["plugin", "marketplace", "upgrade", "wilbe"]],
        ["codex", ["plugin", "add", "wilber-agent-access@wilbe"]],
      ];
  for (const [binary, argumentsValue] of commands) {
    const result = spawnSync(binary, argumentsValue, { stdio: "inherit" });
    if (result.status !== 0) {
      throw new WilberCliError("The client could not update Wilber Agent Access.", {
        code: "client_update_failed",
      });
    }
  }
  if (host === "claude") {
    line("Update installed. If Claude asks, run /reload-plugins. Otherwise it will load in your next task.");
  } else {
    line("Update installed. Open a new Codex task, then ask it to verify Wilber Agent Access.");
  }
}

function authHelp() {
  line(`Wilber Agent Access ${VERSION} authentication\n`);
  line("Portfolio founder: wilber auth login --audience founder");
  line("Captain: wilber auth login --audience captain");
  line("Team member: wilber auth login");
  line("Team member on a cloud computer: wilber auth login --no-browser; open the printed authorization URL in that same computer's browser.");
  line("Sign in with your own Wilbe account and review the permission checklist.");
  line("Keep this task running while approval completes; Wilber checks automatically.");
  line("If approval times out or this task was interrupted, run the matching login command again.");
  line("Then run wilber whoami and wilber doctor to verify the saved connection.");
  line("wilber auth logout removes this device's copy; revoke the connection in Profile Settings > AI access.");
}

function help() {
  line(`Wilber Agent Access ${VERSION}\n`);
  line("Usage:");
  line("  wilber auth <login|status|logout>  Browser authorization by default");
  line("  wilber auth login --audience founder|captain  Approve a scoped personal-agent connection");
  line("  wilber whoami [--json]");
  line("  wilber doctor [--json]");
  line("  wilber tools list | wilber tools call <name> [--arguments-file <json-file>]");
  line("  wilber update [--check] [--json]");
  line("  wilber workflows <list|inspect|export|fork|validate|propose>");
  line("  wilber demand <campaigns|campaign|search|person|person-pipeline|campaign-events|source-routes|institutional-routes|institutional-route>");
  line("  wilber request <campaign-context|relationship-context|submit|admin-submit|status|continue>");
  line("  wilber media credentials <install|status>");
  line("  wilber build upload <local-file> --task-id <id> --program-version-id <id> --expected-revision <revision> --step-id <step> --request-id <id> --reviewed");
  line("  wilber files upload <local-file> --prepare-tool <tool> --arguments-file <reviewed-target.json> --request-id <uuid> --reviewed");
  line("  wilber account export --output <private-local.json>");
  line("  wilber build status <upload-id> [--json]");
  line("\nPortfolio founders: wilber auth login --audience founder");
  line("Captains: wilber auth login --audience captain");
  line("Team members: wilber auth login");
  line("Founder and Captain connections use only their returned MCP tools; team workflow commands may be unavailable.");
  line("Run wilber auth login --help for approval and recovery steps.");
}

async function proxyRequest(message) {
  async function execute(token) {
    return fetch(endpoint(), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2026-07-28",
        ...(message.method ? { "Mcp-Method": message.method } : {}),
        ...(message.method === "tools/call" && message.params?.name ? { "Mcp-Name": message.params.name } : {}),
        ...clientHeaders(
          "mcp_proxy",
          message.method === "tools/call" && message.params?.name
            ? message.params.name
            : message.method,
        ),
      },
      body: JSON.stringify(message),
    });
  }
  const auth = await resolveToken();
  let response = await execute(auth.token);
  if (response.status === 401 && ["oauth", "scoped"].includes(auth.kind)) {
    const refreshed = await resolveToken({ forceRefresh: true, rejectedToken: auth.token, expectedConnection: auth });
    if (refreshed.token !== auth.token) response = await execute(refreshed.token);
  }
  rememberLatestVersion(response);
  const text = await response.text();
  if (!response.ok) {
    // Do not expose arbitrary response payloads through the MCP transport.
    let failureBody=null;
    try { const parsed=JSON.parse(text); if(["revision_conflict","upload_pending","invalid_request","build_file_write_required","build_start_required","build_task_locked","public_sharing_approval_required","upload_expired"].includes(parsed?.error))failureBody={error:parsed.error}; } catch {}
    const error = requestFailure(response.status, failureBody, auth);
    throw error;
  }
  if (!Object.hasOwn(message, "id")) return null;
  if (!text) return null;
  try {
    const body = JSON.parse(text);
    if (
      message.method === "initialize" &&
      isNewerVersion(latestClientVersion) &&
      body?.result &&
      typeof body.result === "object"
    ) {
      const existing = typeof body.result.instructions === "string"
        ? `${body.result.instructions} `
        : "";
      body.result.instructions = `${existing}A Wilber Agent Access update is available. Ask the user once whether they want you to run wilber update. After updating, follow the client reload instruction before using Wilber again.`;
    }
    return body;
  } catch {
    return {
      jsonrpc: "2.0",
      id: message.id ?? null,
      error: { code: -32000, message: `Wilber returned HTTP ${response.status}` },
    };
  }
}

export async function runMcpProxy() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const rawLine of rl) {
    if (!rawLine.trim()) continue;
    let message;
    try {
      message = JSON.parse(rawLine);
    } catch {
      process.stdout.write(`${JSON.stringify(proxyError({ id: null }, -32700, "Invalid JSON."))}\n`);
      continue;
    }
    if (!message || typeof message !== "object" || Array.isArray(message) ||
        message.jsonrpc !== "2.0" || typeof message.method !== "string" ||
        (Object.hasOwn(message, "id") && message.id !== null && typeof message.id !== "string" && typeof message.id !== "number")) {
      process.stdout.write(`${JSON.stringify(proxyError({ id: null }, -32600, "Invalid JSON-RPC request."))}\n`);
      continue;
    }
    const isNotification = !Object.hasOwn(message, "id");
    try {
      const response = await proxyRequest(message);
      if (!isNotification && response) process.stdout.write(`${JSON.stringify(response)}\n`);
    } catch (error) {
      if (isNotification) continue;
      const text = error instanceof WilberCliError
        ? error.message
        : "Wilber could not be reached. Check your connection and try again. Preserve the same request key and unchanged content after an uncertain submission.";
      process.stdout.write(`${JSON.stringify(proxyError(message, -32000, text))}\n`);
    }
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseArguments(argv);
  const [command, action, ...args] = positional;
  currentClientOperation = [command, action]
    .filter(Boolean)
    .join("_")
    .replace(/[^a-z0-9_.+-]/gi, "_")
    .slice(0, 80) || null;
  if (command === "auth" && flags.help) return authHelp();
  if (!command || command === "help" || flags.help) return help();
  if (command === "version" || flags.version) return line(VERSION);
  if (command === "mcp-proxy") return runMcpProxy();
  if (command === "auth") return handleAuth(action, flags);
  if (command === "whoami") {
    const profile = await callTool("wilber_access_get");
    if (flags.json) jsonOutput(profile);
    else {
      line(`${profile.identity.displayName || profile.identity.email} (${profile.identity.role})`);
      if (Array.isArray(profile.projectIds)) line(`Projects: ${profile.projectIds.length}`);
      line(`Permissions: ${profile.permissions.join(", ")}`);
      line(profile.audience ? "Submissions: limited to approved connection permissions" : "External effects: disabled");
    }
    return;
  }
  if (command === "doctor") return doctor(flags);
  if (command === "tools") return handleTools(action, args, flags);
  if (command === "update") return updateClient(flags);
  if (command === "workflows") return handleWorkflows(action, args, flags);
  if (command === "demand") return handleDemand(action, args, flags);
  if (command === "request") return handleRequest(action, args, flags);
  if (command === "media") return handleMedia(action, args, flags);
  if (command === "build" && action === "upload") {
    const receipt=await uploadBuildFile(args[0],flags,{endpoint,configDirectory,writePrivateJson,callTool,resolveToken,requestFailure});
    if(flags.json)jsonOutput(receipt);else line(`File saved to your Build task. Receipt: ${receipt.upload_id}`);
    return;
  }
  if (command === "files" && action === "upload") {
    const receipt=await transferScopedFile(args[0],flags,{endpoint,configDirectory,writePrivateJson,callTool,resolveToken,requestFailure});
    if(flags.json)jsonOutput(receipt);else line(receipt.status==='verified'?`File bytes verified. The message has not been sent; use upload ${receipt.upload_id} with the authorised message.`:`File transfer saved. Receipt: ${receipt.upload_id}`);
    return;
  }
  if (command === "account" && action === "export") {
    const result=await exportScopedAccount(flags,{endpoint,callTool,resolveToken,requestFailure});
    if(flags.json)jsonOutput(result);else line(`Your account export was saved privately to ${result.path}.`);
    return;
  }
  if (command === "build" && action === "status") {
    const result=await callTool("wilber_build_file_status",{upload_id:args[0]});
    if(flags.json)jsonOutput(result);else line(result.status==="committed"?"File saved and attached to the task.":"Upload prepared; the file has not been attached. Resume the original upload command.");
    return;
  }
  throw new WilberCliError(`Unknown command: ${command}. Run \`wilber help\`.`);
}

// Node resolves filesystem aliases before loading modules. Compare real paths so
// a plugin installed under an aliased or Unicode path still starts when invoked.
const isEntrypoint = process.argv[1] && existsSync(process.argv[1]) &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(path.resolve(process.argv[1]));
if (isEntrypoint) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : "Wilber command failed.";
    process.stderr.write(`Error: ${message}\n`);
    if (process.env.WILBER_DEBUG === "1" && error instanceof Error) {
      process.stderr.write(`${error.stack}\n`);
    }
    process.exitCode = error?.status === 401 || error?.status === 403 ? 3 : 1;
  });
}
