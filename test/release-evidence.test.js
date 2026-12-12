import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { URL } from "node:url";

// Validate archived records only. This does not rerun a cold boot or a large transfer.
const read = url => JSON.parse(readFileSync(url, "utf8"));
const time = value => { const result = Date.parse(value); assert.ok(Number.isFinite(result)); return result; };
function metrics(value, key = "") {
  if (typeof value === "number") assert.ok(Number.isFinite(value) && value >= 0, key);
  if (key === "sha256" || /Sha256$/.test(key)) {
    assert.equal(typeof value, "string", key); assert.match(value, /^[a-f0-9]{64}$/, key);
  }
  if (value && typeof value === "object") for (const [name, item] of Object.entries(value)) metrics(item, name);
}
function orderedStages(stages, names, previousEnd = 0) {
  for (const name of names) {
    const stage = stages[name], start = time(stage.startUtc), end = time(stage.endUtc);
    assert.ok(start >= previousEnd && end >= start, name);
    // Stage timestamps have whole-second precision; measured durations retain decimals.
    assert.ok(Math.abs((end - start) / 1000 - stage.seconds) <= 1.01, name);
    previousEnd = end;
  }
  return previousEnd;
}

test("archived Linux cold boot preserves identity, authenticated work and DNS recovery ordering", () => {
  const record = read(new URL("../docs/evidence/linux-cold-boot-20261129.json", import.meta.url));
  metrics(record);
  const first = record.initialBoot, second = record.coldBoot;
  assert.notEqual(first.bootId, second.bootId);
  assert.equal(first.phase, "initial-boot"); assert.equal(second.phase, "cold-boot");
  assert.equal(first.nodeId, second.nodeId); assert.match(first.nodeId, /^node_[a-f0-9-]{36}$/);
  assert.equal(first.sha256, second.sha256); assert.equal(first.bytes, second.bytes);
  assert.ok(Number.isSafeInteger(first.bytes) && first.bytes > 0);
  assert.equal(record.setup.hostFilesystemMounts, 0); assert.equal(second.copyReread, true);
  for (const boot of [first, second]) {
    assert.match(boot.bootId, /^[a-f0-9-]{36}$/);
    assert.ok(time(boot.finishedUtc) > time(boot.bootStartUtc));
    assert.equal(boot.reachUnit.ActiveState, "active"); assert.equal(boot.reachUnit.UnitFileState, "enabled");
    assert.equal(boot.observerUnitEnabled, true); assert.equal(boot.noHostMounts, true);
    assert.equal(boot.localAuth, "static_bearer"); assert.equal(boot.authenticatedAfterDns, true);
    assert.equal(boot.anonymousStatus, 401);
    const dns = boot.dns, states = dns.routeStates;
    assert.ok(states.length >= 2 && states.slice(0, -1).every(state => state === "pending"));
    assert.equal(states.at(-1), "ready_for_registration");
    assert.ok(dns.negativeResponses > 0 && dns.positiveResponses > 0);
    assert.ok(dns.recoveryMs >= dns.blockedForMs);
    assert.ok(dns.recoveryMs <= time(boot.finishedUtc) - time(boot.bootStartUtc));
  }
  assert.ok(time(first.finishedUtc) < time(second.bootStartUtc));
  assert.ok(time(record.testedAtUtc) >= time(second.finishedUtc));
});

test("archived transfer audits match each trial's entries, file count and logical bytes", () => {
  const record = read(new URL("../docs/evidence/transfer-acceptance-20261129.json", import.meta.url));
  metrics(record); time(record.asOfUtc);
  assert.equal(record.schemaVersion, 1); assert.equal(record.status, "verified");
  for (const [key, hash] of Object.entries(record.runtime.scratchRevisionTimeline)) {
    if (key !== "format") assert.match(hash, /^[a-f0-9]{64}$/, key);
  }
  for (const [trial, audits] of [[record.physical10, record.physical10.independentAudits],
    [record.sparse100, record.sparse100.independentGoldenAudits]]) {
    assert.ok(trial.entries >= trial.filePaths && trial.filePaths > 0);
    assert.ok(Object.keys(audits).length > 0);
    for (const [name, audit] of Object.entries(audits)) {
      assert.equal(audit.verifiedEntries, trial.entries, name);
      assert.equal(audit.files, trial.filePaths, name);
      assert.equal(audit.logicalBytes, trial.logicalBytes, name);
      assert.equal(audit.mismatches, 0, name);
    }
  }
  const physical = record.physical10, sparse = record.sparse100, restart = physical.macLocalRestart;
  assert.equal(restart.matchedBytes + restart.literalBytes, physical.logicalBytes);
  assert.ok(restart.retainedBytes >= restart.matchedBytes);
  assert.equal(restart.sourceBackupRestoreGoldenAudit.filePathsPerTree, physical.filePaths);
  assert.equal(restart.sourceBackupRestoreGoldenAudit.trees, 3);
  assert.equal(restart.sourceBackupRestoreGoldenAudit.mismatches, 0);
  assert.equal(physical.exactPackageVerifiedFsyncRestore, true);
  assert.equal(sparse.independentGoldenAudits.source.allocatedBytes, sparse.sourceAllocatedBytes);
  assert.equal(sparse.independentGoldenAudits.ubuntuReceiver.allocatedBytes, sparse.ubuntuReceiverAllocatedBytes);
  assert.equal(sparse.independentGoldenAudits.ubuntuRestore.allocatedBytes, sparse.restore.allocatedBytes);
  assert.equal(sparse.restore.verified, true); assert.equal(sparse.restore.finalPackageFreshRestoreVerified, true);
  assert.ok(sparse.sourceAllocatedBytes < sparse.logicalBytes);
});

test("archived allocated transfer links file totals, restored hashes, follow-up and cleanup accounting", () => {
  const record = read(new URL("../docs/evidence/transfer-allocated100-20261129.json", import.meta.url));
  metrics(record); assert.equal(record.result, "passed");
  const payload = record.payload, measured = record.measurements, follow = record.followUpCandidate;
  const files = measured.sourceAndRestoredFiles;
  assert.equal(payload.files, 10); assert.equal(files.length, payload.files);
  assert.equal(new Set(files.map(file => file.name)).size, payload.files);
  for (const file of files) { assert.match(file.name, /^part-\d{2}\.bin$/); assert.ok(Number.isSafeInteger(file.bytes) && file.bytes > 0); }
  assert.equal(files.reduce((sum, file) => sum + file.bytes, 0), payload.logicalBytes);
  assert.ok(payload.allocatedSourceBytes >= payload.logicalBytes && payload.allocatedRestoredBytes >= payload.logicalBytes);
  assert.equal(measured.sourceConcatenatedSha256, measured.restoredConcatenatedSha256);
  assert.equal(measured.distinctInodesFromReceiver, true);
  assert.equal(follow.original100GbCandidate, record.largeRunCommit);
  assert.equal(follow.logicalBytes, payload.logicalBytes); assert.equal(follow.inventorySha256, measured.productInventorySha256);
  assert.equal(follow.result, "passed");
  const small = follow.freshSmallTransfer;
  assert.equal(small.precomputedSourceFileSha256, small.detachedRestoredFileSha256);
  assert.ok(small.bytes > 0 && small.rsyncBytesSent >= small.bytes);
  assert.equal(small.repeatSend.sameReceiverJobId, true); assert.equal(small.repeatSend.returnedVerifiedExistingJob, true);
  assert.deepEqual(small.repeatSend.dataTransportCounters, {});
  const end = orderedStages(measured.stages, ["copy", "send", "restore", "read_restored_with_gnu_sha256"]);
  assert.ok(Math.abs((end - time(measured.stages.copy.startUtc)) / 1000 - measured.productCopyToEndIndependentReadbackSeconds) <= 1.01);
  const last = orderedStages(follow.stages, ["final-verify-100gb", "final-fresh-copy", "final-fresh-send", "final-repeat-send", "final-fresh-restore"], end);
  assert.equal(time(follow.finishedUtc), last);
  const cleanup = record.fixtureCleanup;
  assert.equal(cleanup.fixtureAllocatedBytesBefore - cleanup.retainedFixtureBytesAtSampling, cleanup.fixtureBytesReclaimed);
  assert.ok(cleanup.fixtureBytesReclaimed > 0);
  for (const key of ["ownedGuestStoppedThenDeleted", "ownedGuestDirectoryAbsent", "sourceAndJobCopiesDeleted", "existingGuestsRemainedAtRecordedBaseline"]) assert.equal(cleanup[key], true, key);
});
