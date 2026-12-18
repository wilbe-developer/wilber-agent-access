#!/usr/bin/env node
// The source package is the versioned Wilbe marketplace release. This installer
// creates only local, dependency-free CLI/skill files; authorization stays in Wilber.
import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const plugin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(path.join(plugin, 'plugin.json'), 'utf8'));
const version = manifest.version;
const argv = process.argv.slice(2);
const root = argv.length === 0 ? '/workspace/wilber' : argv.length === 2 && argv[0] === '--root' && path.isAbsolute(argv[1]) ? path.resolve(argv[1]) : null;
if (!root || root === path.parse(root).root) throw new Error('Usage: node install-grok-bot.mjs [--root <private-absolute-directory>]');
if (manifest.name !== 'wilber-agent-access' || manifest.author?.name !== 'Wilbe' || !/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error('Unrecognized Wilber Agent Access release. Use the official versioned Wilbe marketplace.');
}
if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Wilber requires Node.js 22 or newer.');

async function existing(target) {
  try { return await lstat(target); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function checkDirectory(target, info) {
  if (!info.isDirectory() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid())) {
    throw new Error(`Refusing an unmanaged or foreign directory: ${target}`);
  }
}

async function privateDirectory(target) {
  const info = await existing(target);
  if (info) checkDirectory(target, info);
  else await mkdir(target, { mode: 0o700 });
  await chmod(target, 0o700);
}

async function atomicFile(target, bytes, mode = 0o600) {
  const info = await existing(target);
  if (info && (!info.isFile() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid()))) {
    throw new Error(`Refusing an unmanaged or foreign file: ${target}`);
  }
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bytes, { mode, flag: 'wx' });
    await chmod(temporary, mode);
    await rename(temporary, target);
  } finally { await rm(temporary, { force: true }); }
}

async function copyFiles(source, target) {
  await privateDirectory(target);
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) await copyFiles(from, to);
    else if (entry.isFile()) await atomicFile(to, await readFile(from));
    else throw new Error(`Unexpected package entry: ${entry.name}`);
  }
}

const rootInfo = await existing(root);
const marker = path.join(root, 'INSTALL.json');
if (rootInfo) {
  checkDirectory(root, rootInfo);
  const markerInfo = await existing(marker);
  if (markerInfo) {
    if (!markerInfo.isFile() || markerInfo.isSymbolicLink() || (process.getuid && markerInfo.uid !== process.getuid())) {
      throw new Error('Existing installation marker is not a private regular file.');
    }
    const previous = JSON.parse(await readFile(marker, 'utf8'));
    if (previous.package !== manifest.name || previous.harness !== 'grok-bot') {
      throw new Error('Refusing to replace a different installation.');
    }
  } else if ((await readdir(root)).length) {
    throw new Error('Refusing to install into a nonempty unmanaged directory.');
  }
}
await privateDirectory(root);
const identity = { package: manifest.name, harness: 'grok-bot' };
const receipt = { ...identity, version };
// Mark the dedicated root before copying so rerunning repairs interrupted installs.
if (!(await existing(marker))) await atomicFile(marker, `${JSON.stringify(identity, null, 2)}\n`);
for (const name of ['private', 'bin', 'runtime', 'skills']) await privateDirectory(path.join(root, name));
const runtime = path.join(root, 'runtime', version);
await privateDirectory(runtime);
await privateDirectory(path.join(runtime, 'bin'));
for (const filename of ['wilber.mjs', 'build-upload.mjs', 'file-transfer.mjs', 'account-export.mjs', 'scoped-renewal.mjs']) {
  await atomicFile(path.join(runtime, 'bin', filename), await readFile(path.join(plugin, 'bin', filename)));
}
const skillName = 'wilber-agent-access';
const skillRoot = path.join(root, 'skills', skillName);
await copyFiles(path.join(plugin, 'skills', skillName), skillRoot);
const adapter = await readFile(path.join(skillRoot, 'references', 'grok-bot.md'), 'utf8');
await atomicFile(path.join(root, 'GROK-BOT-INSTRUCTIONS.md'), adapter.replaceAll('/workspace/wilber', root));
const launcher = `#!/bin/sh
set -eu
root="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)"
# Constrain this connection to its own private local store and official endpoint.
unset WILBER_ACCESS_TOKEN WILBER_API_URL WILBER_OAUTH_PROTECTED_RESOURCE_URL
export WILBER_CONFIG_DIR="$root/private"
export WILBER_MEDIA_CONFIG_DIR="$root/private/media"
export WILBER_YOUTUBE_CONFIG_DIR="$root/private/youtube"
export WILBER_CLIENT_HOST=grok-bot
export WILBER_DISABLE_KEYCHAIN=1
exec node "$root/runtime/${version}/bin/wilber.mjs" "$@"
`;
await atomicFile(path.join(root, 'bin', 'wilber'), launcher, 0o700);
await atomicFile(marker, `${JSON.stringify(receipt, null, 2)}\n`);
console.log(JSON.stringify({ ...receipt, launcher: path.join(root, 'bin', 'wilber'), instructions: path.join(root, 'GROK-BOT-INSTRUCTIONS.md'), next: 'Reuse or authorize your own Wilbe connection, then verify with whoami and doctor.' }));
