import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const bomPath = 'sbom.cdx.json';
const dependencySections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
];
const identityPattern =
  /^(?:(@[a-z0-9][a-z0-9._-]*)\/)?([a-z0-9][a-z0-9._-]*)@(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)$/;

function readText(path) {
  return readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function property(name, value) {
  return { name: `foundryvtt-mcp:bun:${name}`, value };
}

function componentFromIdentity(identity, type) {
  const match = typeof identity === 'string' && identity.match(identityPattern);
  if (!match) throw new Error(`Unsupported locked package identity ${identity}`);
  const [, group, name, version] = match;
  const namespace = group ? `${encodeURIComponent(group)}/` : '';
  const purl = `pkg:npm/${namespace}${name}@${encodeURIComponent(version)}`;
  return { type, 'bom-ref': purl, ...(group && { group }), name, version, purl };
}

function compareMap(manifest, lock, section) {
  const declared = manifest[section] ?? {};
  const locked = lock[section] ?? {};
  const names = Object.keys(declared);
  if (
    names.length !== Object.keys(locked).length ||
    names.some((key) => declared[key] !== locked[key])
  ) {
    throw new Error(`package.json and bun.lock ${section} differ. Run bun install first.`);
  }
}

function readPatchHashes(patches) {
  const hashes = new Map();
  for (const [identity, path] of Object.entries(patches)) {
    if (!/^patches\/[a-z0-9@.+_-]+\.patch$/i.test(path)) {
      throw new Error(`Unsupported patch path for ${identity}: ${path}`);
    }
    hashes.set(identity, { path, hash: sha256(readText(path)) });
  }
  return hashes;
}

function lockedComponent(location, entry, patches) {
  if (!Array.isArray(entry) || entry.length !== 4 || entry[1] !== '') {
    throw new Error(`Unsupported locked package source or format at ${location}`);
  }
  const [identity, , metadata, integrity] = entry;
  const component = componentFromIdentity(identity, 'library');
  if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)) {
    throw new Error(`Invalid SHA-512 integrity value at ${location}`);
  }
  const digest = Buffer.from(integrity.slice('sha512-'.length), 'base64');
  component.hashes = [{ alg: 'SHA-512', content: digest.toString('hex') }];

  const properties = [];
  for (const key of ['os', 'cpu', 'libc']) {
    if (metadata[key] !== undefined) properties.push(property(key, JSON.stringify(metadata[key])));
  }
  const patch = patches.get(identity);
  if (patch) {
    properties.push(property('patch', patch.path), property('patch-sha256', patch.hash));
  }
  if (properties.length) component.properties = properties;
  return component;
}

function generateBom() {
  const manifest = JSON.parse(readText('package.json'));
  const lockText = readText('bun.lock');
  const lock = Bun.JSONC.parse(lockText);
  const workspace = lock.workspaces?.[''];
  if (
    lock.lockfileVersion !== 1 ||
    lock.configVersion !== 1 ||
    !workspace ||
    Object.keys(lock.workspaces).length !== 1 ||
    manifest.workspaces ||
    !lock.packages ||
    Array.isArray(lock.packages) ||
    typeof lock.packages !== 'object'
  ) {
    throw new Error(
      'Unsupported bun.lock format. This generator requires a single root workspace and Bun lockfile format 1.',
    );
  }
  if (workspace.name !== manifest.name) throw new Error('package.json and bun.lock names differ.');
  for (const section of dependencySections) compareMap(manifest, workspace, section);
  for (const section of ['overrides', 'patchedDependencies']) compareMap(manifest, lock, section);

  const root = componentFromIdentity(`${manifest.name}@${manifest.version}`, 'application');
  const patches = readPatchHashes(lock.patchedDependencies ?? {});
  const components = new Map();
  const locations = new Map();
  const identities = new Set();
  for (const [location, entry] of Object.entries(lock.packages)) {
    const component = lockedComponent(location, entry, patches);
    const previous = components.get(component.purl);
    if (previous && JSON.stringify(previous) !== JSON.stringify(component)) {
      throw new Error(`Conflicting lockfile entries for ${component.purl}`);
    }
    components.set(component.purl, component);
    locations.set(location, component.purl);
    identities.add(entry[0]);
  }
  for (const identity of patches.keys()) {
    if (!identities.has(identity)) throw new Error(`Patch has no locked package: ${identity}`);
  }

  const direct = new Set();
  for (const section of dependencySections) {
    for (const name of Object.keys(workspace[section] ?? {})) {
      const purl = locations.get(name);
      if (!purl) throw new Error(`Direct package ${name} has no lockfile resolution`);
      direct.add(purl);
    }
  }

  return {
    $schema: 'https://cyclonedx.org/schema/bom-1.6.schema.json',
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: {
      component: root,
      properties: [property('lockfile-sha256', sha256(lockText))],
    },
    components: [...components.keys()].sort().map((purl) => components.get(purl)),
    dependencies: [{ ref: root.purl, dependsOn: [...direct].sort() }],
  };
}

try {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== '--check')) {
    throw new Error('Usage: bun scripts/sbom.mjs [--check]');
  }
  const expected = `${JSON.stringify(generateBom(), null, 2)}\n`;
  if (args.length === 0) {
    writeFileSync(bomPath, expected);
  } else {
    let actual;
    try {
      actual = readText(bomPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      throw new Error(`${bomPath} is missing. Run bun run sbom:generate and commit the result.`);
    }
    if (actual !== expected) {
      throw new Error(`${bomPath} is stale. Run bun run sbom:generate and commit the result.`);
    }
    console.log(`${bomPath} matches the current Bun dependency inventory.`);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
