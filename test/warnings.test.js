import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';

import { isSqliteExperimentalWarning, silenceSqliteExperimentalWarning } from '../src/warnings.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const SQLITE = 'SQLite is an experimental feature and might change at any time';

test('only the SQLite ExperimentalWarning is recognized', () => {
  assert.equal(isSqliteExperimentalWarning(SQLITE, 'ExperimentalWarning'), true);
  assert.equal(isSqliteExperimentalWarning(SQLITE, { type: 'ExperimentalWarning' }), true);
  const error = new Error(SQLITE);
  error.name = 'ExperimentalWarning';
  assert.equal(isSqliteExperimentalWarning(error), true);
  assert.equal(isSqliteExperimentalWarning('VM Modules is an experimental feature', 'ExperimentalWarning'), false);
  assert.equal(isSqliteExperimentalWarning(SQLITE, 'DeprecationWarning'), false);
  assert.equal(isSqliteExperimentalWarning('Something about sqlite'), false);
});

test('the filter drops the SQLite warning and passes every other one through', () => {
  const emitted = [];
  const proc = { emitWarning(...args) { emitted.push(args); } };
  silenceSqliteExperimentalWarning(proc);
  proc.emitWarning(SQLITE, 'ExperimentalWarning');
  proc.emitWarning('Fetch is an experimental feature', 'ExperimentalWarning');
  proc.emitWarning('Buffer() is deprecated', 'DeprecationWarning', 'DEP0005');
  assert.deepEqual(emitted, [
    ['Fetch is an experimental feature', 'ExperimentalWarning'],
    ['Buffer() is deprecated', 'DeprecationWarning', 'DEP0005'],
  ]);
});

test('in a real process the SQLite warning is silent and other warnings still print', () => {
  const module = pathToFileURL(path.join(here, '..', 'src', 'warnings.js')).href;
  const script = `
    const { silenceSqliteExperimentalWarning } = await import(${JSON.stringify(module)});
    silenceSqliteExperimentalWarning();
    process.emitWarning(${JSON.stringify(SQLITE)}, 'ExperimentalWarning');
    process.emitWarning('Something else is experimental', 'ExperimentalWarning');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(result.status, 0);
  assert.ok(!result.stderr.includes('SQLite'), result.stderr);
  assert.match(result.stderr, /ExperimentalWarning: Something else is experimental/);
});

test('bin/crewboss.js installs the filter before loading the CLI', () => {
  const source = fs.readFileSync(path.join(here, '..', 'bin', 'crewboss.js'), 'utf8');
  assert.ok(!/^import .*cli\.js/m.test(source), 'the CLI must not be imported statically');
  assert.ok(source.indexOf('silenceSqliteExperimentalWarning()') < source.indexOf("import('../src/cli.js')"));
});
