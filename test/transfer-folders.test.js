import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/transfer-folders.py', import.meta.url));
const python = spawnSync('python3', ['--version'], { encoding: 'utf8' });
const rsync = spawnSync('rsync', ['--version'], { encoding: 'utf8' });
const skip = process.platform === 'win32' || python.status !== 0 || !/rsync\s+version [3-9]\./.test(rsync.stdout ?? '')
  ? 'Requires POSIX, Python 3 and rsync 3.' : false;

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'reach-folder-transfer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  await mkdir(source);
  return { root, source, job: path.join(root, 'job'), recovered: path.join(root, 'restore') };
}

function run(...args) {
  return invoke(args);
}

function invoke(args, env = process.env) {
  const child = spawnSync('python3', [script, ...args], { encoding: 'utf8', timeout: 60_000, env });
  assert.ifError(child.error);
  if (child.status !== 0) {
    return { error: JSON.parse(child.stderr), status: child.status };
  }
  return JSON.parse(child.stdout);
}

test('copy, verify, and restore match an independently generated fixture inventory', { skip }, async (t) => {
  const { source, job, recovered } = await fixture(t);
  const name = '보고서 α.txt';
  const bytes = Buffer.from('deterministic input\n');
  const expected = createHash('sha256').update(bytes).digest('hex');
  await mkdir(path.join(source, 'empty'));
  await writeFile(path.join(source, name), bytes);
  await chmod(path.join(source, name), 0o640);
  await utimes(path.join(source, name), 1_710_000_000, 1_710_000_000);
  await link(path.join(source, name), path.join(source, 'hard'));
  await symlink(name, path.join(source, 'soft'));
  const copy = run('copy', source, job);
  assert.equal(copy.status, 'verified');
  assert.equal(run('verify', job).inventorySha256, copy.inventorySha256);
  const repeated = run('copy', source, job);
  assert.equal(repeated.reusedVerifiedJob, true);
  assert.equal(repeated.jobId, copy.jobId);
  assert.equal(run('restore', job, recovered).inventorySha256, copy.inventorySha256);
  assert.equal(run('restore', job, recovered).reusedVerifiedJob, true);
  const data = path.join(recovered, 'data');
  assert.deepEqual((await readdir(data)).sort(), ['empty', 'hard', 'soft', name].sort());
  assert.equal(createHash('sha256').update(await readFile(path.join(data, name))).digest('hex'), expected);
  assert.equal(await readlink(path.join(data, 'soft')), name);
  const original = await stat(path.join(data, name));
  assert.equal(original.ino, (await lstat(path.join(data, 'hard'))).ino);
  assert.equal(original.mode & 0o777, 0o640);
  assert.equal(original.mtimeMs, 1_710_000_000_000);
});

test('a changed source, damaged payload or unexpected destination entry prevents verified completion', { skip }, async (t) => {
  const { source, job, recovered } = await fixture(t);
  const item = path.join(source, 'input');
  await writeFile(item, 'aaaa');
  assert.equal(run('copy', source, job).status, 'verified');
  const originalTime = (await stat(item)).mtime;
  await writeFile(item, 'bbbb');
  await utimes(item, originalTime, originalTime);
  assert.equal(run('copy', source, job).error.code, 'source_changed');
  const data = path.join(job, 'data', 'input');
  await writeFile(data, 'cccc');
  assert.equal(run('verify', job).error.code, 'destination_changed');
  assert.equal(run('restore', job, recovered).error.code, 'destination_changed');
  await assert.rejects(stat(recovered), { code: 'ENOENT' });
  await rm(data);
  await writeFile(path.join(job, 'data', 'unexpected'), 'extra');
  assert.match(run('verify', job).error.detail, /missing=1, extra=1/);
});

test('overlapping folders, external symlinks, unrelated destinations and changed manifests fail closed', { skip }, async (t) => {
  const { root, source, job } = await fixture(t);
  await writeFile(path.join(source, 'input'), 'a');
  assert.equal(run('copy', source, path.join(source, 'nested')).error.code, 'overlapping_roots');
  const unrelated = path.join(root, 'unrelated');
  await mkdir(unrelated, { mode: 0o700 });
  await writeFile(path.join(unrelated, 'untouched'), 'x');
  assert.equal(run('copy', source, unrelated).error.code, 'destination_conflict');
  await symlink('../unrelated', path.join(source, 'outside'));
  assert.equal(run('copy', source, job).error.code, 'unsupported_link');
  await rm(path.join(source, 'outside'));
  assert.equal(run('copy', source, job).status, 'verified');
  assert.equal(run('restore', job, source).error.code, 'overlapping_roots');
  await writeFile(path.join(job, 'manifest.json'), '[]');
  assert.equal(run('verify', job).error.code, 'invalid_manifest');
  assert.equal(await readFile(path.join(unrelated, 'untouched'), 'utf8'), 'x');
});

test('interrupt a running rsync, retain the partial file and resume the same job without replay', { skip, timeout: 35_000 }, async (t) => {
  const { source, job } = await fixture(t);
  const payload = randomBytes(8 * 1024 * 1024);
  await writeFile(path.join(source, 'large'), payload);
  const child = spawn('python3', [script, 'copy', source, job, '--bwlimit', '768'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'close');
  let error = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { error += chunk; });
  child.stdout.resume();
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exit;
  });
  const deadline = Date.now() + 16_000;
  let partial = false;
  while (!partial && Date.now() < deadline && child.exitCode === null) {
    const names = await readdir(path.join(job, 'scratch')).catch(() => []);
    for (const name of names) {
      const info = await stat(path.join(job, 'scratch', name)).catch(() => null);
      if (info && info.size >= 512 * 1024) partial = true;
    }
    if (!partial) await sleep(30);
  }
  assert.equal(partial, true, error);
  assert.equal(run('copy', source, job).error.code, 'job_busy');
  const first = JSON.parse(await readFile(path.join(job, 'job.json'), 'utf8'));
  child.kill('SIGINT');
  assert.notEqual((await exit)[0], 0);
  assert.equal(JSON.parse(error).code, 'interrupted');
  assert.equal(run('verify', job).error.code, 'incomplete_job');
  const result = run('copy', source, job);
  assert.equal(result.status, 'verified', JSON.stringify(result));
  assert.equal(result.jobId, first.id);
  assert.equal(result.lastAttempt.resumed, true);
  assert.ok(result.lastAttempt.matchedBytes > 0, JSON.stringify(result));
  assert.ok(result.lastAttempt.literalBytes < payload.length);
  assert.deepEqual(await readFile(path.join(job, 'data', 'large')), payload);
  assert.deepEqual(await readdir(path.join(job, 'data')), ['large']);
});

test('a moved backup can be independently restored using its original inventory digest', { skip }, async (t) => {
  const { root, source, job, recovered } = await fixture(t);
  await writeFile(path.join(source, 'one'), 'portable bytes');
  const original = run('copy', source, job);
  const moved = path.join(root, 'moved');
  await rename(job, moved);
  assert.equal(run('verify', moved).error.code, 'job_identity_changed');
  assert.equal(run('restore', moved, recovered, '--expect-sha256', '0'.repeat(64)).error.code, 'invalid_manifest');
  const restored = run('restore', moved, recovered, '--expect-sha256', original.inventorySha256);
  assert.equal(restored.inventorySha256, original.inventorySha256);
  assert.equal(await readFile(path.join(recovered, 'data', 'one'), 'utf8'), 'portable bytes');
});

test('a transient rsync error automatically recovers; permanent permission refusal stops immediately', { skip }, async (t) => {
  const { root, source, job } = await fixture(t);
  await writeFile(path.join(source, 'input'), 'fixture bytes');
  const bin = path.join(root, 'bin');
  await mkdir(bin);
  const actual = spawnSync('sh', ['-c', 'command -v rsync'], { encoding: 'utf8' }).stdout.trim();
  const launcher = path.join(bin, 'rsync');
  const counter = path.join(root, 'attempts');
  await writeFile(launcher, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then exec "$TEST_REAL_RSYNC" "$@"; fi',
    'echo attempt >> "$TEST_COUNT"',
    'if [ "$TEST_FAULT" = "permission" ]; then echo "Permission denied" >&2; exit 23; fi',
    'if [ "$(wc -l < "$TEST_COUNT")" -eq 1 ]; then echo "Connection timed out" >&2; exit 30; fi',
    'exec "$TEST_REAL_RSYNC" "$@"',
  ].join('\n'), { mode: 0o700 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_REAL_RSYNC: actual, TEST_COUNT: counter };
  const result = invoke(['copy', source, job], env);
  assert.equal(result.status, 'verified', JSON.stringify(result));
  assert.equal(result.lastAttempt.attempts, 2);
  await rm(counter);
  const refused = invoke(['copy', source, path.join(root, 'second')], { ...env, TEST_FAULT: 'permission' });
  assert.equal(refused.error.code, 'permission_denied');
  assert.equal((await readFile(counter, 'utf8')).trim(), 'attempt');
});
