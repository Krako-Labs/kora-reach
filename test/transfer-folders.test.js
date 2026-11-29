import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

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
  const emptyIdentity = (await stat(unrelated)).ino;
  assert.equal(run('copy', source, unrelated).error.code, 'destination_conflict');
  assert.equal((await stat(unrelated)).ino, emptyIdentity);
  assert.deepEqual(await readdir(unrelated), []);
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
    'if [ "$1" = "--version" ] || [ "$1" = "--sparse" ]; then exec "$TEST_REAL_RSYNC" "$@"; fi',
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

test('failures report counts without private names, and metadata input must be bounded regular data', { skip }, async (t) => {
  const { source, job } = await fixture(t);
  const secretName = 'confidential-test-name';
  await writeFile(path.join(source, secretName), 'test');
  assert.equal(run('copy', source, job).status, 'verified');
  await rm(path.join(job, 'data', secretName));
  const mismatch = run('verify', job).error;
  assert.deepEqual(mismatch.counts, { missing: 1, extra: 0, changed: 0 });
  assert.equal(JSON.stringify(mismatch).includes(secretName), false);
  assert.equal(JSON.stringify(run('verify', path.join(source, secretName, 'entry')).error).includes(secretName), false);
  const metadata = path.join(job, 'manifest.json');
  await rm(metadata);
  const fifo = spawnSync('mkfifo', [metadata]);
  assert.equal(fifo.status, 0);
  assert.equal(run('verify', job).error.code, 'invalid_metadata');
  await rm(metadata);
  const created = spawnSync('python3', ['-c', 'import sys;open(sys.argv[1],"wb").truncate(65*1024**2)', metadata]);
  assert.equal(created.status, 0);
  assert.equal(run('verify', job).error.code, 'invalid_metadata');
});

test('an unavailable destination flush leaves the job incomplete and safely resumable', { skip }, async (t) => {
  const { source, job } = await fixture(t);
  await writeFile(path.join(source, 'file'), 'flush me');
  const code = [
    'import importlib.util,os,pathlib,stat,sys',
    'spec=importlib.util.spec_from_file_location("folders",sys.argv[1]); f=importlib.util.module_from_spec(spec); spec.loader.exec_module(f)',
    'actual=f.flush_destination',
    'def fail(fd):',
    '    if stat.S_ISREG(os.fstat(fd).st_mode): raise f.TransferError("durability_unavailable","injected fault")',
    '    actual(fd)',
    'f.flush_destination=fail',
    'try: f.copy(pathlib.Path(sys.argv[2]).resolve(),pathlib.Path(sys.argv[3]).resolve(),None)',
    'except f.TransferError as exc: assert exc.code=="durability_unavailable"',
    'else: raise AssertionError("receipt published before flushing payload")',
  ].join('\n');
  const fault = spawnSync('python3', ['-B', '-c', code, script, source, job], { encoding: 'utf8' });
  assert.equal(fault.status, 0, fault.stderr);
  assert.equal(run('verify', job).error.code, 'incomplete_job');
  assert.equal(run('copy', source, job).status, 'verified');
});

test('space estimates use verified logical content and the destination rsync writer', { skip }, async (t) => {
  const { root, source } = await fixture(t);
  const input = path.join(source, 'zeroed');
  const size = 16 * 1024 * 1024;
  const data = Buffer.alloc(size);
  data[0] = 1;
  data[size - 1] = 1;
  await writeFile(input, data);
  const code = [
    'import importlib.util,json,pathlib,sys',
    'spec=importlib.util.spec_from_file_location("folders",sys.argv[1]); m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)',
    'storage={}; entries=m.inventory(pathlib.Path(sys.argv[2]),storage=storage)',
    'ratio=m.sparse_allocation_ratio(pathlib.Path(sys.argv[3]))',
    'print(json.dumps([m.bytes_needed(entries,storage,0),m.bytes_needed(entries,storage,1),ratio]))',
  ].join('\n');
  const result = spawnSync('python3', ['-B', '-c', code, script, source, root], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const [sparse, full, ratio] = JSON.parse(result.stdout);
  assert.equal(sparse, 2 * 1024 * 1024);
  assert.equal(full, size);
  assert.ok(ratio >= 0 && ratio <= 1);
});

// Stop the fixture process at the first regular-file flush. This exercises the
// command's publication boundary without relying on the names of private files.
function interruptFirstFlush(mode, entry, ...args) {
  const injection = [
    'import errno, os, runpy, signal, stat, sys',
    'mode, entry = sys.argv[1:3]',
    'original = os.fsync',
    'def interrupt(fd):',
    '    if stat.S_ISREG(os.fstat(fd).st_mode):',
    '        if mode == "kill": os.kill(os.getpid(), signal.SIGKILL)',
    '        raise OSError(errno.ENOSPC, "fixture write interrupted")',
    '    return original(fd)',
    'os.fsync = interrupt',
    'sys.argv = [entry, *sys.argv[3:]]',
    'runpy.run_path(entry, run_name="__main__")',
  ].join('\n');
  const child = spawnSync('python3', ['-IB', '-c', injection, mode, entry, ...args],
    { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(child.error);
  if (mode === 'kill') {
    assert.equal(child.signal, 'SIGKILL', child.stderr);
  } else {
    assert.equal(child.status, 1, child.stderr);
    assert.equal(JSON.parse(child.stderr).code, 'insufficient_space');
  }
}

test('copy and restore recover at the same paths after interrupted initial metadata writes', { skip }, async (t) => {
  const { source, job, recovered } = await fixture(t);
  const contents = 'initialization recovery fixture';
  await writeFile(path.join(source, 'payload'), contents);

  interruptFirstFlush('full', script, 'copy', source, job);
  const copy = run('copy', source, job);
  assert.equal(copy.status, 'verified', JSON.stringify(copy));
  assert.equal(run('copy', source, job).jobId, copy.jobId);

  interruptFirstFlush('kill', script, 'restore', job, recovered);
  const restore = run('restore', job, recovered);
  assert.equal(restore.status, 'verified', JSON.stringify(restore));
  assert.equal(restore.inventorySha256, copy.inventorySha256);
  assert.equal(run('restore', job, recovered).jobId, restore.jobId);
  assert.equal(await readFile(path.join(recovered, 'data', 'payload'), 'utf8'), contents);
});

test('receiver preparation recovers at the same path after its process is killed', {
  skip: skip || (process.getuid?.() === 0 && 'Receiver requires an unprivileged account.'),
}, async (t) => {
  const { job } = await fixture(t);
  const peer = fileURLToPath(new URL('../scripts/transfer-peer.py', import.meta.url));
  const args = [peer, 'prepare', job, '--host', 'fixture-node', '--sha256', '0'.repeat(64)];
  interruptFirstFlush('kill', ...args);
  function prepare() {
    const result = spawnSync('python3', args, { encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const profile = prepare();
  assert.match(profile.id, /^[0-9a-f]{32}$/);
  assert.equal(prepare().id, profile.id);
});

test('concurrent first copies publish one job identity', { skip }, async (t) => {
  const { source, job } = await fixture(t);
  await writeFile(path.join(source, 'payload'), 'concurrent initialization');
  const exec = promisify(execFile);
  const attempts = await Promise.allSettled(Array.from({ length: 4 }, () =>
    exec('python3', [script, 'copy', source, job], { timeout: 10_000 })));
  const published = [];
  for (const attempt of attempts) {
    if (attempt.status === 'fulfilled') {
      const receipt = JSON.parse(attempt.value.stdout);
      assert.equal(receipt.status, 'verified');
      published.push(receipt.jobId);
    } else {
      assert.ok(attempt.reason.stderr, String(attempt.reason));
      assert.equal(JSON.parse(attempt.reason.stderr).code, 'job_busy', attempt.reason.stderr);
    }
  }
  assert.ok(published.length > 0, 'at least one initializer should finish');
  assert.deepEqual([...new Set(published)], [run('verify', job).jobId]);
});
