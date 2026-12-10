import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test } from 'bun:test';

const script = fileURLToPath(new URL('./sbom.mjs', import.meta.url));
const checksum = `sha512-${Buffer.alloc(64, 42).toString('base64')}`;
const scopedPurl = 'pkg:npm/%40example/dependency@2.0.0';
let directory;
let manifest;
let lockfile;

function writeInputs() {
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(directory, 'bun.lock'), JSON.stringify(lockfile));
}

function run(...args) {
  return spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: 'utf8' });
}

function readBom() {
  return readFileSync(join(directory, 'sbom.cdx.json'), 'utf8');
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'foundry-mcp-sbom-'));
  manifest = {
    name: 'fixture',
    version: '1.2.3',
    dependencies: { '@example/dependency': '^2.0.0' },
    patchedDependencies: { '@example/dependency@2.0.0': 'patches/example.patch' },
  };
  lockfile = {
    lockfileVersion: 1,
    configVersion: 1,
    workspaces: { '': { name: manifest.name, dependencies: manifest.dependencies } },
    patchedDependencies: manifest.patchedDependencies,
    packages: {
      '@example/dependency': ['@example/dependency@2.0.0', '', {}, checksum],
      'other/@example/dependency': ['@example/dependency@1.0.0', '', {}, checksum],
      'other/optional': ['optional@3.0.0', '', { os: 'linux', cpu: 'x64' }, checksum],
      'another/@example/dependency': ['@example/dependency@2.0.0', '', {}, checksum],
    },
  };
  mkdirSync(join(directory, 'patches'));
  writeFileSync(join(directory, 'patches/example.patch'), 'fixture patch');
  writeInputs();
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

test('generates a repeatable inventory with distinct versions, platform packages, and hashes', () => {
  expect(run().status).toBe(0);
  const original = readBom();
  const bom = JSON.parse(original);
  expect(bom.bomFormat).toBe('CycloneDX');
  expect(bom.specVersion).toBe('1.6');
  expect(bom.metadata.component).toMatchObject({ name: 'fixture', version: '1.2.3' });
  expect(bom.components.map(({ purl }) => purl)).toEqual([
    'pkg:npm/%40example/dependency@1.0.0',
    scopedPurl,
    'pkg:npm/optional@3.0.0',
  ]);
  expect(bom.components[1].hashes).toEqual([{ alg: 'SHA-512', content: '2a'.repeat(64) }]);
  expect(bom.components[1].properties).toContainEqual({
    name: 'foundryvtt-mcp:bun:patch',
    value: 'patches/example.patch',
  });
  expect(bom.components[2].properties).toContainEqual({
    name: 'foundryvtt-mcp:bun:os',
    value: '"linux"',
  });
  expect(bom.dependencies).toEqual([{ ref: 'pkg:npm/fixture@1.2.3', dependsOn: [scopedPurl] }]);
  expect(run().status).toBe(0);
  expect(readBom()).toBe(original);
  expect(run('--check').status).toBe(0);
});

test('fails for a missing or edited inventory and never rewrites it in check mode', () => {
  const missing = run('--check');
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain('missing');
  expect(run().status).toBe(0);
  const path = join(directory, 'sbom.cdx.json');
  writeFileSync(path, '{}\n');
  const stale = run('--check');
  expect(stale.status).toBe(1);
  expect(stale.stderr).toContain('stale');
  expect(readFileSync(path, 'utf8')).toBe('{}\n');
});

test('detects changes to locked versions, patch contents, and application version', () => {
  expect(run().status).toBe(0);
  lockfile.packages['other/optional'][0] = 'optional@3.0.1';
  writeInputs();
  expect(run('--check').status).toBe(1);
  expect(run().status).toBe(0);
  writeFileSync(join(directory, 'patches/example.patch'), 'changed patch');
  expect(run('--check').status).toBe(1);
  expect(run().status).toBe(0);
  manifest.version = '1.2.4';
  writeInputs();
  expect(run('--check').status).toBe(1);
});

test('release-please updates each application version field in the generated SBOM', () => {
  const config = JSON.parse(readFileSync(new URL('../release-please-config.json', import.meta.url)));
  const versionPaths = config.packages['.']['extra-files']
    .filter(({ type, path }) => type === 'json' && path === 'sbom.cdx.json')
    .map(({ jsonpath }) => jsonpath);
  expect(versionPaths).toEqual([
    '$.metadata.component.version',
    "$.metadata.component['bom-ref']",
    '$.metadata.component.purl',
    '$.dependencies[0].ref',
  ]);
  expect(run().status).toBe(0);
  const { metadata, dependencies } = JSON.parse(readBom());
  const purl = `pkg:npm/${manifest.name}@${manifest.version}`;
  expect(metadata.component.version).toBe(manifest.version);
  expect(metadata.component['bom-ref']).toBe(purl);
  expect(metadata.component.purl).toBe(purl);
  expect(dependencies[0].ref).toBe(purl);
});

test('rejects a manifest dependency missing from the lockfile', () => {
  manifest.devDependencies = { 'new-package': '^1.0.0' };
  writeInputs();
  const result = run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('devDependencies differ');
});

test('rejects unknown package sources and conflicting integrity values', () => {
  lockfile.packages['other/optional'][0] = 'optional@github:example/optional';
  writeInputs();
  const unsupported = run();
  expect(unsupported.status).toBe(1);
  expect(unsupported.stderr).toContain('Unsupported locked package');
  delete lockfile.packages['other/optional'];
  lockfile.packages['another/@example/dependency'][3] =
    `sha512-${Buffer.alloc(64, 10).toString('base64')}`;
  writeInputs();
  const conflicting = run();
  expect(conflicting.status).toBe(1);
  expect(conflicting.stderr).toContain('Conflicting lockfile entries');
});
