import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('the installed sample uses the consuming application and bundles its assets', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'react-sample-'));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const bin = fileURLToPath(new URL('./build.mjs', import.meta.url));
  const app = JSON.parse(readFileSync('package.json'));
  copyFileSync('package.json', join(cwd, 'package.json'));
  execFileSync(process.execPath, [bin, 'prod'], { cwd });
  const html = readFileSync(join(cwd, 'prod/index.html'), 'utf8');
  assert.ok(html.includes('<title>' + app.productName + '</title>'));
  assert.equal(JSON.parse(readFileSync(join(cwd, 'prod/app-version.json'))).version, process.env.MYSCOUTEE_VERSION || app.version);
  for (const [, asset] of html.matchAll(/(?:src|href)="\.\/(assets\/[^"]+)"/g)) {
    assert.ok(existsSync(join(cwd, 'prod', asset)), asset);
  }
});
