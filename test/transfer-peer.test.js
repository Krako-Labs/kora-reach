import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const local = fileURLToPath(new URL('../scripts/transfer-folders.py', import.meta.url));
const peer = fileURLToPath(new URL('../scripts/transfer-peer.py', import.meta.url));
const rsync = spawnSync('rsync', ['--version'], { encoding: 'utf8' });
const python = spawnSync('python3', ['--version']);
const skip = process.platform === 'win32' || process.getuid?.() === 0 || python.status !== 0 ||
  !/rsync\s+version [3-9]\./.test(rsync.stdout ?? '') ? 'Requires an unprivileged POSIX user, Python 3 and rsync 3.' : false;

function cli(args, env = process.env) {
  const r = spawnSync('python3', args, { encoding: 'utf8', timeout: 25_000, env });
  assert.ifError(r.error);
  return JSON.parse(r.status === 0 ? r.stdout : r.stderr);
}

test('the receiver confines rsync to its reservation, verifies a receipt, and seals writes', { skip }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'reach-peer-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const original = path.join(root, 'original');
  const receive = path.join(root, 'receiver with spaces');
  const profilePath = path.join(root, 'profile.json');
  await mkdir(source);
  await writeFile(path.join(source, '문서'), 'checked on the receiving side');
  const copy = cli([local, 'copy', source, original]);
  const profile = cli([peer, 'prepare', receive, '--host', 'test-node', '--sha256', copy.inventorySha256]);
  assert.equal(profile.manifestSha256, copy.inventorySha256);
  await writeFile(profilePath, JSON.stringify(profile));

  // This fixture replaces only SSH authentication/transport. Both real rsync processes and
  // the receiver's fixed module, filesystem writes and independent verification run normally.
  const shim = path.join(root, 'ssh');
  await writeFile(shim, [
    '#!/usr/bin/env python3',
    'import os, shlex, sys',
    'args=sys.argv[1:]',
    'index=args.index("test-node")',
    'assert "StrictHostKeyChecking=yes" in args[:index] and "BatchMode=yes" in args[:index]',
    'cmd=shlex.split(" ".join(args[index+1:]))',
    'assert cmd[0]=="python3" and cmd[1]==os.environ["TEST_RECEIVER"]',
    'assert cmd[2] in ("status", "serve", "finish")',
    'os.execvp(cmd[0],cmd)',
  ].join('\n'));
  await chmod(shim, 0o700);
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, TEST_RECEIVER: path.join(profile.directory, 'transfer-peer.py') };
  const pushed = cli([peer, 'send', original, profilePath], env);
  assert.equal(pushed.status, 'verified', JSON.stringify(pushed));
  assert.equal(pushed.jobId, profile.id);
  assert.equal(pushed.inventorySha256, copy.inventorySha256);
  assert.ok(pushed.transport.rsyncBytesSent > 0);
  const again = cli([peer, 'send', original, profilePath], env);
  assert.equal(again.reusedVerifiedJob, true);
  assert.deepEqual(again.transport, {});
  const sealed = cli([path.join(receive, 'transfer-peer.py'), 'serve', profile.id, '--server', '--daemon', '.']);
  assert.equal(sealed.code, 'job_sealed');
  const restored = path.join(root, 'recovered');
  assert.equal(cli([local, 'restore', receive, restored]).status, 'verified');
  assert.equal(await readFile(path.join(restored, 'data', '문서'), 'utf8'), 'checked on the receiving side');
  await writeFile(path.join(receive, 'data', '문서'), 'changed');
  assert.equal(cli([peer, 'send', original, profilePath], env).status, 'incomplete');
});

test('unmatched reservations and invalid SSH aliases are refused before any transfer', { skip }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'reach-peer-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const original = path.join(root, 'original');
  await mkdir(source);
  await writeFile(path.join(source, 'a'), 'source');
  cli([local, 'copy', source, original]);
  const bad = cli([peer, 'prepare', path.join(root, 'bad'), '--host', 'unknown host', '--sha256', '0'.repeat(64)]);
  assert.equal(bad.code, 'invalid_peer');
  const folder = path.join(root, 'receive');
  const profile = cli([peer, 'prepare', folder, '--host', 'test-node', '--sha256', '0'.repeat(64)]);
  const p = path.join(root, 'profile.json');
  await writeFile(p, JSON.stringify(profile));
  assert.equal(cli([peer, 'send', original, p]).code, 'scope_mismatch');
  assert.equal(cli([path.join(folder, 'transfer-peer.py'), 'status', 'another']).code, 'invalid_peer');
  assert.equal(cli([path.join(folder, 'transfer-peer.py'), 'finish', profile.id]).code, 'incomplete_job');
});

test('direct send recovers a lost setup reply and reuses the same authenticated reservation', { skip }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'reach-peer-automatic-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const realRoot = await realpath(root);
  const source = path.join(realRoot, 'source');
  const job = path.join(realRoot, 'copy');
  const receiver = path.join(realRoot, 'receiver');
  await mkdir(source);
  await writeFile(path.join(source, 'file'), 'actual local rsync');
  const copy = cli([local, 'copy', source, job]);
  const ssh = path.join(realRoot, 'ssh');
  const marker = path.join(realRoot, 'once');
  await writeFile(ssh, [
    '#!/usr/bin/env python3',
    'import os, pathlib, shlex, subprocess, sys',
    'args=sys.argv[1:]',
    'index=args.index("dev-peer")',
    'assert "StrictHostKeyChecking=yes" in args[:index]',
    'cmd=shlex.split(" ".join(args[index+1:]))',
    'if cmd[:3]==["kora","transfer","prepare"]:',
    '    assert cmd[3]==os.environ["TEST_ROOT"]',
    '    cmd=["python3",os.environ["TEST_PEER"],*cmd[2:]]',
    '    marker=pathlib.Path(os.environ["TEST_MARKER"])',
    '    if not marker.exists():',
    '        subprocess.run(cmd,stdout=subprocess.DEVNULL,check=True)',
    '        marker.touch()',
    '        sys.stderr.write("Connection closed by peer")',
    '        sys.exit(255)',
    'else:',
    '    assert cmd[:2]==["python3",str(pathlib.Path(os.environ["TEST_ROOT"])/"transfer-peer.py")]',
    '    assert cmd[2] in ("status","serve","finish")',
    'os.execvp(cmd[0],cmd)',
  ].join('\n'), { mode: 0o700 });
  const env = { ...process.env, PATH: `${realRoot}:${process.env.PATH}`, TEST_PEER: peer, TEST_MARKER: marker, TEST_ROOT: receiver };
  const args = [peer, 'send', job, '--to', 'dev-peer', '--receiver', receiver];
  const first = cli(args, env);
  assert.equal(first.status, 'verified', JSON.stringify(first));
  assert.equal(first.attempts, 2);
  assert.equal(first.inventorySha256, copy.inventorySha256);
  const second = cli(args, env);
  assert.equal(second.reusedVerifiedJob, true);
  assert.equal(second.jobId, first.jobId);
  assert.deepEqual(second.transport, {});
  // A second job with the same contents has a different reservation identity.
  const otherJob = path.join(realRoot, 'another-copy');
  assert.equal(cli([local, 'copy', source, otherJob]).inventorySha256, copy.inventorySha256);
  assert.equal(cli([peer, 'send', otherJob, '--to', 'dev-peer', '--receiver', receiver], env).code, 'destination_conflict');
});

test('peer errors keep validated mismatch counts and omit arbitrary remote diagnostics', { skip }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'reach-peer-privacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const job = path.join(root, 'job');
  await mkdir(source);
  await writeFile(path.join(source, 'a'), 'a');
  cli([local, 'copy', source, job]);
  const ssh = path.join(root, 'ssh');
  await writeFile(ssh, [
    '#!/usr/bin/env python3',
    'import json,os,sys',
    'if os.environ.get("TEST_RAW"): print("private-remote-filename",file=sys.stderr)',
    'else: print(json.dumps({"code":"destination_changed","detail":"private-remote-filename","counts":{"missing":3,"extra":1,"changed":2}}),file=sys.stderr)',
    'sys.exit(1)',
  ].join('\n'), { mode: 0o700 });
  const env = { ...process.env, PATH: `${root}:${process.env.PATH}` };
  const args = [peer, 'send', job, '--to', 'dev-peer', '--receiver', '/private-job'];
  const report = cli(args, env);
  assert.equal(report.code, 'destination_changed');
  assert.deepEqual(report.counts, { missing: 3, extra: 1, changed: 2 });
  assert.equal(JSON.stringify(report).includes('private-remote-filename'), false);
  assert.equal(JSON.stringify(cli(args, { ...env, TEST_RAW: 'yes' })).includes('private-remote-filename'), false);
});
