import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/transfer-fixture.py', import.meta.url));
const skip = process.platform === 'win32' ? 'Requires POSIX link and mode semantics.' : false;
const stamp = 1_710_000_000;
const contents = Buffer.from('small audit fixture — 한글\n');
const filename = '한글/자료.txt';

// Exercise the real audit command with a small, independently authored proof.
// This does not invoke either large-data generator or the ext4 image reader.
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'reach-fixture-audit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tree = path.join(root, 'tree');
  await mkdir(tree);
  for (const name of ['한글', 'empty']) await mkdir(path.join(tree, name));
  await writeFile(path.join(tree, filename), contents);
  await chmod(path.join(tree, filename), 0o640);
  await utimes(path.join(tree, filename), stamp, stamp);
  await link(path.join(tree, filename), path.join(tree, 'hard'));
  await symlink(filename, path.join(tree, 'soft'));
  for (const name of ['한글', 'empty']) {
    await chmod(path.join(tree, name), 0o750);
    await utimes(path.join(tree, name), stamp, stamp);
  }
  const entry = { size: contents.length, sha256: createHash('sha256').update(contents).digest('hex'), mode: 0o640, mtime: stamp };
  const proof = path.join(root, 'independent-proof.json');
  await writeFile(proof, JSON.stringify({
    directories: ['한글', 'empty'],
    directoryMetadata: { '한글': { mode: 0o750, mtime: stamp }, empty: { mode: 0o750, mtime: stamp } },
    links: { soft: filename },
    files: { [filename]: entry, hard: { ...entry, hardlink_to: filename } },
  }));
  return { tree, proof };
}

function audit(tree, proof) {
  const result = spawnSync('python3', [script, 'audit', tree, proof], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error); // Python 3 is an existing transfer prerequisite; its absence must not look like a pass.
  assert.equal(result.signal, null);
  return result;
}

test('fixture audit verifies a small Unicode tree with an independent hard-link and metadata proof', { skip }, async t => {
  const { tree, proof } = await fixture(t);
  const result = audit(tree, proof);
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.verifiedEntries, 5);
  assert.equal(receipt.files, 2);
  assert.equal(receipt.logicalBytes, contents.length * 2);
  assert.equal(receipt.mismatches, 0);
  assert.ok(Number.isSafeInteger(receipt.allocatedBytes) && receipt.allocatedBytes >= 0);
});

const damage = [
  ['same-length content change', /Digest mismatch:/, async tree => {
    const changed = Buffer.from(contents); changed[0] ^= 1;
    await writeFile(path.join(tree, filename), changed);
    await utimes(path.join(tree, filename), stamp, stamp);
  }],
  ['independent replacement of a hard link', /Hard link mismatch:/, async tree => {
    await unlink(path.join(tree, 'hard'));
    await writeFile(path.join(tree, 'hard'), contents);
    await chmod(path.join(tree, 'hard'), 0o640);
    await utimes(path.join(tree, 'hard'), stamp, stamp);
  }],
  ['unexpected inventory entry', /Inventory differs:/, tree => writeFile(path.join(tree, 'extra'), 'unexpected')],
  ['changed directory permissions', /Directory mismatch:/, tree => chmod(path.join(tree, 'empty'), 0o700)],
];

for (const [name, message, mutate] of damage) {
  test(`fixture audit rejects ${name}`, { skip }, async t => {
    const { tree, proof } = await fixture(t);
    await mutate(tree);
    const result = audit(tree, proof);
    assert.equal(result.status, 1);
    assert.equal(result.stdout.trim(), '');
    assert.match(result.stderr, message);
  });
}
