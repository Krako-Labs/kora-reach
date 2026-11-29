#!/usr/bin/env python3
"""Transfer a verified folder job to a single private receiver through authenticated SSH."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import time
import uuid

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("transfer_folders", HERE / "transfer-folders.py")
folders = importlib.util.module_from_spec(SPEC)
sys.dont_write_bytecode = True
SPEC.loader.exec_module(folders)
Error = folders.TransferError


def alias(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.-]{0,127}", value):
        raise Error("invalid_peer", "Select an existing SSH host alias.")
    return value


def profile_value(profile):
    if not isinstance(profile, dict) or profile.get("format") != 1:
        raise Error("invalid_peer", "Expected a receiver profile created by prepare.")
    alias(profile.get("peer", ""))
    root = Path(profile.get("directory", ""))
    if (not root.is_absolute() or any(ord(c) < 32 for c in str(root))
            or ".." in root.parts or not re.fullmatch(r"[0-9a-f]{32}", profile.get("id", ""))
            or not re.fullmatch(r"[0-9a-f]{64}", profile.get("manifestSha256", ""))):
        raise Error("invalid_peer", "The receiver profile contains an invalid scope or digest.")
    return profile


def prepare(args):
    folders.rsync_binary()
    if os.geteuid() == 0:
        raise Error("unsafe_receiver", "Reserve the receiver as an unprivileged user.")
    root = folders.job_path(args.directory)
    if any(ord(c) < 32 for c in str(root)):
        raise Error("invalid_peer", "Control characters are unsupported in a receiver root.")
    profile = profile_value({"format": 1, "id": uuid.uuid4().hex, "peer": args.host,
                             "directory": str(root), "manifestSha256": args.sha256})
    if args.source_id:
        try:
            profile["sourceId"] = str(uuid.UUID(args.source_id))
        except ValueError as exc:
            raise Error("invalid_peer", "Expected the original source job ID.") from exc
    with folders.locked(root, create=True) as (_lock_fd, created):
        if created:
            job = {"format": 1, "id": profile["id"], "kind": "received", "jobRoot": folders.binding(root),
                   "source": {"type": "peer"}, "manifestSha256": args.sha256, "profile": profile,
                   "status": "receiving", "createdAt": folders.timestamp()}
            folders.save(root / "job.json", job)
        else:
            job = folders.read_job(root)
            if job["kind"] != "received":
                raise Error("destination_conflict", "This directory belongs to another job.")
            existing = profile_value(job.get("profile") or folders.load(root / "receiver.json"))
            keys = ("directory", "manifestSha256", "peer", "sourceId")
            if any(existing.get(key) != profile.get(key) for key in keys):
                raise Error("destination_conflict", "The reserved receiver belongs to a different transfer.")
            profile = existing
            if job.get("receiverPrepared"):
                return profile
        (root / "incoming").mkdir(mode=0o700, exist_ok=True)
        folders.save(root / "receiver.json", profile)
        # The SSH entry and module config live outside the writable incoming folder.
        for name in ("transfer-folders.py", "transfer-peer.py"):
            temporary = root / f".{name}.preparing"
            with (HERE / name).open("rb") as source, temporary.open("wb") as output:
                shutil.copyfileobj(source, output)
                output.flush()
                folders.flush_destination(output.fileno())
            os.replace(temporary, root / name)
        settings = ["use chroot = no", f"[{profile['id']}]", f"path = {root / 'incoming'}",
                    "read only = no", "write only = yes", "list = no", "munge symlinks = no",
                    "refuse options = delete* remove-source-files devices specials"]
        with (root / "rsyncd.conf").open("w", encoding="utf8") as config:
            config.write("\n".join(settings) + "\n")
            config.flush()
            folders.flush_destination(config.fileno())
        job.update(receiverPrepared=True, sparseHoleRatio=folders.sparse_allocation_ratio(root))
        folders.save(root / "job.json", job)
        return profile


def receiver(action, reservation):
    # SSH calls one of these fixed verbs on the prepared job's own receiver.
    with folders.locked(HERE) as (lock_fd, _created):
        profile = profile_value(folders.load(HERE / "receiver.json"))
        job = folders.read_job(HERE)
        if reservation != profile["id"] or job["id"] != reservation or str(HERE) != profile["directory"]:
            raise Error("invalid_peer", "The receiver does not match its original job.")
        if action == "status":
            return {"id": reservation, "status": job["status"], "manifestSha256": job["manifestSha256"],
                    "availableBytes": shutil.disk_usage(HERE).free, "sparseHoleRatio": job.get("sparseHoleRatio", 1.0),
                    "empty": not any((HERE / "incoming").iterdir())}
        if action == "serve":
            if job["status"] != "receiving":
                raise Error("job_sealed", "This receiver is closed for writes.")
            # rsync speaks its protocol over this existing SSH process. It opens no TCP listener.
            command = [folders.rsync_binary(), "--server", "--daemon", f"--config={HERE / 'rsyncd.conf'}", "."]
            outcome = subprocess.run(command, pass_fds=(lock_fd,))
            raise SystemExit(outcome.returncode)
        if job["status"] == "verified":
            return folders.summary(job, folders.verify(HERE, job), True)
        incoming = HERE / "incoming"
        manifest_path = HERE / "manifest.json"
        data_path = HERE / "data"
        if job["status"] == "receiving":
            if set(os.listdir(incoming)) != {"manifest.json", "data"}:
                raise Error("incomplete_job", "Receiver still needs the full inventory and data folder.")
            observed = folders.load(incoming / "manifest.json", folders.MAX_MANIFEST_BYTES)
            if folders.digest(observed) != profile["manifestSha256"]:
                raise Error("invalid_manifest", "Received inventory disagrees with the source digest.")
            folders.compare(observed, folders.inventory(incoming / "data"), "destination_mismatch")
            job["status"] = "sealing"
            folders.save(HERE / "job.json", job)
        # Only this reserved worker can publish, and a restart can finish either atomic rename.
        for target in (manifest_path, data_path):
            if not os.path.lexists(target):
                os.rename(incoming / target.name, target)
        manifest = folders.read_manifest(HERE, job)
        folders.compare(manifest, folders.inventory(data_path, durable=True), "destination_mismatch")
        remaining = os.open(incoming, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
        try:
            folders.flush_destination(remaining)
        finally:
            os.close(remaining)
        folders.save(manifest_path, manifest)
        job.update(status="verified", verifiedAt=folders.timestamp())
        folders.save(HERE / "job.json", job)
        return folders.summary(job, manifest)


def ssh_settings(args):
    command = ["ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
               "-o", "ForwardAgent=no", "-o", "ClearAllForwardings=yes",
               "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ConnectTimeout=10",
               "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"]
    if args.known_hosts:
        command.extend(["-o", f"UserKnownHostsFile={args.known_hosts.resolve(strict=True)}"])
    if args.ssh_config:
        command.extend(["-F", str(args.ssh_config.resolve(strict=True))])
    return command


def remote_error(result):
    detail = result.stderr.strip()
    try:
        report = json.loads(detail)
        code = report.get("code")
        messages = {
            "destination_conflict": "The requested receiver belongs to another job.",
            "permission_denied": "The receiver cannot access the requested scope.",
            "insufficient_space": "The receiver lacks enough free space.",
            "job_busy": "Another operation is using this receiver.",
            "temporary_connection_failure": "The receiver connection was interrupted.",
            "invalid_manifest": "The receiver could not validate the source inventory.",
            "invalid_metadata": "The receiver rejected invalid transfer metadata.",
            "destination_mismatch": "The received inventory differs from the source.",
            "destination_changed": "The verified receiver contents changed.",
            "invalid_peer": "The published receiver does not match the requested scope.",
            "job_sealed": "The receiver is closed for writes.",
            "incomplete_job": "The receiver has not received the full transfer.",
            "durability_unavailable": "The receiver could not flush the verified contents.",
        }
        counts = report.get("counts")
        if not (isinstance(counts, dict) and set(counts) == {"missing", "extra", "changed"} and
                all(type(value) is int and 0 <= value <= 10**9 for value in counts.values())):
            counts = None
        if code in messages:
            return Error(code, messages[code], counts)
    except (ValueError, TypeError, KeyError, AttributeError):
        pass
    for marker in ("Permission denied", "Host key verification failed", "REMOTE HOST IDENTIFICATION HAS CHANGED"):
        if marker in detail:
            return Error("peer_authentication_required", "The approved SSH identity and host key must match.")
    if "No space left on device" in detail:
        return Error("insufficient_space", "The receiver ran out of storage. Resume the same job after freeing space.")
    if result.returncode == 127 and "kora" in detail:
        return Error("peer_install_required", "Install the transfer-capable KORA CLI on the selected receiver.")
    if result.returncode in (10, 12, 30, 35, 255) and any(word in detail.lower() for word in (
            "timed out", "reset by peer", "connection refused", "connection closed", "connection unexpectedly closed", "broken pipe",
            "temporary failure", "network is unreachable")):
        return Error("temporary_connection_failure", "The approved receiver connection was interrupted.")
    return Error("peer_failed", f"The receiver exited with status {result.returncode}.")


def send(args):
    if args.bwlimit is not None and args.bwlimit < 1:
        raise Error("invalid_bandwidth", "--bwlimit must be positive.")
    if bool(args.profile) == bool(args.to or args.receiver):
        raise Error("invalid_peer", "Choose a receiver profile or specify both --to and --receiver.")
    if not args.profile and (not args.to or not args.receiver):
        raise Error("invalid_peer", "Both --to and --receiver are required for a direct transfer.")
    if args.receiver and (not args.receiver.is_absolute() or ".." in args.receiver.parts
                          or any(ord(c) < 32 for c in str(args.receiver))):
        raise Error("invalid_peer", "Select the receiver's absolute job directory.")
    saved = profile_value(folders.load(args.profile)) if args.profile else None
    host = saved["peer"] if saved else alias(args.to)
    ssh = ssh_settings(args)
    def request(command):
        result = subprocess.run([*ssh, host, shlex.join(command)], capture_output=True, text=True, errors="replace")
        if result.returncode:
            raise remote_error(result)
        return json.loads(result.stdout)
    root = folders.job_path(args.job)
    with folders.locked(root, shared=True):
        job = folders.read_job(root)
        storage = {}
        manifest = folders.verify(root, job, storage=storage)
        source_digest = folders.digest(manifest)
        stats = {}
        for attempt in range(1, 4):
            try:
                if saved:
                    profile = saved
                else:
                    profile = profile_value(request(["kora", "transfer", "prepare", str(args.receiver),
                        "--host", host, "--sha256", source_digest, "--source-id", job["id"]]))
                    if (profile["peer"] != host or profile["directory"] != str(args.receiver)
                            or profile.get("sourceId") != str(uuid.UUID(job["id"]))):
                        raise Error("scope_mismatch", "The published receiver does not match the requested transfer.")
                if (profile["manifestSha256"] != source_digest or
                        (profile.get("sourceId") and profile["sourceId"] != str(uuid.UUID(job["id"])))):
                    raise Error("scope_mismatch", "This receiver was reserved for another source job.")
                entry = ["python3", str(Path(profile["directory"]) / "transfer-peer.py")]
                state = request([*entry, "status", profile["id"]])
                if state.get("id") != profile["id"] or state.get("manifestSha256") != profile["manifestSha256"]:
                    raise Error("scope_mismatch", "SSH reached a different receiver.")
                if state["status"] == "receiving":
                    if state.get("empty") and state["availableBytes"] < folders.bytes_needed(
                            manifest, storage, state.get("sparseHoleRatio", 1.0)):
                        raise Error("insufficient_space", "The receiver lacks space for the planned transfer.")
                    # --rsync-path is a fixed product entry point. Its only argument is the reservation ID.
                    server = shlex.join([*entry, "serve", profile["id"]])
                    rsync = [folders.rsync_binary(), "--recursive", "--times", "--perms", "--hard-links",
                             "--links", "--sparse", "--partial", "--no-whole-file", "--checksum", "--compress",
                             "--relative", "--stats", "-e", shlex.join(ssh), f"--rsync-path={server}"]
                    if args.bwlimit:
                        rsync.append(f"--bwlimit={args.bwlimit}")
                    result = subprocess.run([*rsync, "--", "./manifest.json", "./data/", f"{host}::{profile['id']}/"],
                                            cwd=root, env={**os.environ, "LC_ALL": "C"},
                                            capture_output=True, text=True, errors="replace")
                    if result.returncode:
                        raise remote_error(result)
                    for label, key in (("Literal data", "literalBytes"), ("Matched data", "matchedBytes"),
                                       ("Total bytes sent", "rsyncBytesSent"), ("Total bytes received", "rsyncBytesReceived")):
                        match = re.search(rf"^{label}: ([\d,]+)", result.stdout, re.MULTILINE)
                        if match:
                            stats[key] = int(match.group(1).replace(",", ""))
                receipt = request([*entry, "finish", profile["id"]])
                if (receipt.get("status") != "verified" or receipt.get("inventorySha256") != profile["manifestSha256"]
                        or receipt.get("jobId") != profile["id"]):
                    raise Error("unverified_receiver", "The receiver has not verified the promised contents.")
                return {**receipt, "sshPeer": host, "transport": stats, "attempts": attempt}
            except Error as exc:
                if exc.code != "temporary_connection_failure" or attempt == 3:
                    raise
                time.sleep(attempt)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="verb", required=True)
    reserve = commands.add_parser("prepare", help="On the receiver, reserve a new directory for one inventory.")
    reserve.add_argument("directory", type=Path)
    reserve.add_argument("--host", required=True, help="Existing SSH host alias used by the sender.")
    reserve.add_argument("--source-id", help="Bind this reservation to one original job.")
    reserve.add_argument("--sha256", required=True, help="Original inventory digest printed by copy.")
    push = commands.add_parser("send", help="Send a verified job to a preapproved receiver and verify its receipt.")
    push.add_argument("job", type=Path)
    push.add_argument("profile", nargs="?", type=Path, help="Optional prepublished receiver profile.")
    push.add_argument("--to", help="Registered SSH host alias for a direct transfer.")
    push.add_argument("--receiver", type=Path, help="Absolute new private job directory on that peer.")
    push.add_argument("--ssh-config", type=Path, help="Existing trusted SSH configuration.")
    push.add_argument("--known-hosts", type=Path, help="Trusted OpenSSH known-hosts file.")
    push.add_argument("--bwlimit", type=int, help="Bandwidth limit in KiB/s.")
    for internal in ("serve", "status", "finish"):
        cmd = commands.add_parser(internal, help=argparse.SUPPRESS)
        cmd.add_argument("reservation")
        if internal == "serve":
            cmd.add_argument("protocol", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.verb == "prepare":
        return prepare(args)
    if args.verb == "send":
        return send(args)
    if args.verb == "serve" and args.protocol != ["--server", "--daemon", "."]:
        raise Error("invalid_protocol", "This receiver only accepts the rsync daemon-over-SSH protocol.")
    return receiver(args.verb, args.reservation)


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=True))
    except (Error, OSError, ValueError, KeyError, TypeError, RecursionError, AttributeError) as exc:
        print(json.dumps(folders.error_report(exc), ensure_ascii=True), file=sys.stderr)
        sys.exit(1)
