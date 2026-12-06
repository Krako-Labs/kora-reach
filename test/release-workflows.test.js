import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = relative => readFileSync(new URL('../' + relative, import.meta.url), 'utf8');
const packages = new Map([
  ['.', JSON.parse(read('package.json'))],
  ['apps/reach-node', JSON.parse(read('apps/reach-node/package.json'))],
]);

// Read the current workflows' fixed indentation and scalar/list form. This is
// a contract check, not a general YAML parser or proof that hosted jobs ran.
function block(lines, key, indent) {
  const header = new RegExp('^' + ' '.repeat(indent) + key + ':\\s*(?:#.*)?$');
  const matches = lines.flatMap((line, index) => header.test(line) ? [index] : []);
  assert.equal(matches.length, 1, `expected one ${key} block at indentation ${indent}`);
  const start = matches[0] + 1;
  let end = start;
  while (end < lines.length) {
    const line = lines[end];
    if (line.trim() && !line.trimStart().startsWith('#') && line.length - line.trimStart().length <= indent) break;
    end++;
  }
  return lines.slice(start, end);
}

const value = text => text.trim().replace(/^(['"])(.*)\1$/, '$2');
function verifySteps(lines) {
  const verify = block(block(lines, 'jobs', 0), 'verify', 2);
  return block(verify, 'steps', 4).join('\n').split(/(?=^ {6}- )/m).filter(part => part.trim()).map(part => {
    const directories = [...part.matchAll(/^ {8}working-directory:\s*(.+)$/gm)];
    const runs = [...part.matchAll(/^ {8}run:\s*(.*)$/gm)];
    assert.ok(directories.length <= 1 && runs.length <= 1, 'ambiguous step contract');
    const directory = directories.length ? value(directories[0][1]) : '.';
    if (!runs.length) return { directory, run: '' };
    const first = runs[0][1];
    const run = first === '|' ? part.slice(runs[0].index + runs[0][0].length).split('\n')
      .filter(line => /^ {10}\S|^ {10} +\S/.test(line)).map(line => line.trim()).filter(line => !line.startsWith('#')).join('\n') : first;
    assert.ok(first === '|' || !/^[>|]/.test(first), 'update this bounded reader for a different YAML scalar form');
    return { directory, run };
  });
}

for (const [file, appCheck, runner] of [
  ['.github/workflows/reach-linux.yml', 'check:server', '${{ matrix.os }}'],
  ['.github/workflows/reach-reliability.yml', 'check:ci', 'macos-latest'],
]) {
  test(`${file} retains its PR coverage, read-only token and real npm check commands`, () => {
    const source = read(file), lines = source.split(/\r?\n/);
    assert.equal(lines.filter(line => /^\s*permissions\s*:/.test(line)).length, 1, 'job-level token overrides require explicit review');
    assert.deepEqual(block(lines, 'permissions', 0).map(line => line.trim()).filter(line => line && !line.startsWith('#')), ['contents: read']);
    assert.ok(!lines.some(line => /^\s*defaults:/.test(line)), 'update script resolution before introducing workflow defaults');
    const triggers = block(lines, 'on', 0);
    assert.ok(!triggers.some(line => /^ {2}pull_request_target:/.test(line)));
    assert.ok(triggers.some(line => /^ {2}workflow_dispatch:\s*$/.test(line)));
    const paths = block(block(triggers, 'pull_request', 2), 'paths', 4).map(line => line.trim())
      .filter(line => line && !line.startsWith('#')).map(line => {
        assert.match(line, /^-\s+(['"]).+\1$/);
        return value(line.replace(/^-\s+/, ''));
      });
    for (const required of [file, 'apps/reach-node/**', 'test/**', 'scripts/**', 'package.json']) assert.ok(paths.includes(required), `PR changes to ${required} must trigger this workflow`);
    const branches = block(triggers, 'push', 2).join('\n').match(/branches:\s*\[([^\]]+)\]/);
    assert.ok(branches && branches[1].split(',').map(value).includes('main'));
    const job = block(block(lines, 'jobs', 0), 'verify', 2);
    assert.ok(job.includes('    runs-on: ' + runner));

    const steps = verifySteps(lines);
    assert.ok(steps.some(step => step.directory === 'apps/reach-node' && /^npm ci --ignore-scripts(?: --[\w-]+)*$/.test(step.run)));
    assert.ok(steps.some(step => step.directory === '.' && step.run === 'npm run check'), 'root checks must actually execute');
    assert.ok(steps.some(step => step.directory === 'apps/reach-node' && step.run === 'npm run ' + appCheck), 'app checks must actually execute');
    for (const step of steps) {
      for (const match of step.run.matchAll(/\bnpm(?:\s+--prefix\s+([^\s'"`]+))?\s+run\s+([\w:-]+)/g)) {
        const directory = match[1] ?? step.directory;
        assert.ok(packages.has(directory), `unrecognized npm working directory: ${directory}`);
        assert.equal(typeof packages.get(directory).scripts?.[match[2]], 'string', `${directory}: missing script ${match[2]}`);
      }
    }
  });
}
