import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const manifest = JSON.parse(fs.readFileSync('orca-plugin.json', 'utf8'));
assert.match(manifest.version, /^\d+\.\d+\.\d+$/, 'Expected a stable X.Y.Z version');
if (process.argv[2]) {
  assert.equal(process.argv[2], `v${manifest.version}`, 'Release tag must match manifest version');
}

const entryFiles = [
  manifest.main,
  ...(manifest.icon ? [manifest.icon] : []),
  ...(manifest.cover?.path ? [manifest.cover.path] : []),
  ...(manifest.screenshots ?? []).map(shot => shot.path),
  ...(manifest.contributes?.panels ?? []).map(panel => panel.entry),
  ...(manifest.contributes?.customEditors ?? []).map(editor => editor.entry),
  ...(manifest.contributes?.mcpServers ?? []).flatMap(server =>
    (server.args ?? []).filter(arg => /\.(mjs|js|ts|mts)$/.test(arg)),
  ),
];

for (const file of entryFiles) {
  assert.equal(typeof file, 'string', 'Missing plugin entry path');
  assert(!path.isAbsolute(file) && !file.split(/[\\/]/).includes('..'), `Invalid entry: ${file}`);
  assert(fs.statSync(file).isFile(), `Missing entry: ${file}`);
}

for (const dir of ['mcp', 'scripts']) {
  if (!fs.existsSync(dir)) continue;
  for (const file of fs.readdirSync(dir, { recursive: true })) {
    if (!/\.(mjs|js)$/.test(file)) continue;
    const result = spawnSync(process.execPath, ['--check', path.join(dir, file)], { stdio: 'inherit' });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, `Syntax check failed: ${dir}/${file}`);
  }
}

console.log(`Release checks passed for ${manifest.id} ${manifest.version}`);
