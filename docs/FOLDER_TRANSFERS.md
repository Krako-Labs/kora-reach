# Verified folder transfers

Copy an approved folder, resume an interrupted transfer, and restore a verified copy to a new location. This preview supports POSIX folders on macOS and Linux. Use Python 3.9+ and rsync 3 on both devices. SSH transfers require an already trusted host key and an existing noninteractive SSH login.

- [Copy and resume](#copy-and-resume) a folder without changing the source.
- [Send to a second device](#send-to-a-second-device) using a private receiver.
- [Verify and restore](#verify-and-restore) using the original SHA-256 inventory digest.
- [Supported data](#supported-data) describes the contents and metadata the receipt covers.
- [Acceptance tests](#acceptance-tests) records what survived an interrupted transfer and a clean restore.

<br />

## Copy and resume

The [source quick start](../README.md#verified-folder-transfers) runs the preview directly. To use the shorter `kora` commands in this guide, install the reviewed preview in a separate prefix and add its executable to your current shell.

~~~sh
npm install --global --prefix "$HOME/.local/share/kora-transfer-cli" https://github.com/Krako-Labs/kora-reach.git#b57f65cea1c8230c2aa7789724a679b80fe0030e
export PATH="$HOME/.local/share/kora-transfer-cli/bin:$PATH"
kora transfer --help
~~~

Choose a new private job directory outside the source. Keep the source stable during the copy.

~~~sh
kora transfer copy ./source ./backup-job
~~~

The job records the source identity and SHA-256 inventory before copying. A retry with the same paths reuses the same job. Verified content is available under `backup-job/data`. The receipt reports the entry count, job ID and inventory digest. Keep the original digest separately when you plan to move or restore the backup.

<br />

## Send to a second device

Install the same transfer CLI and rsync 3 on both devices. On the receiver, put the preview executable on the noninteractive SSH login path. From the sender, run `ssh lab-node 'kora transfer prepare --help'` with your trusted SSH alias to check that the preview is available. Choose a private job location for the unprivileged receiving account.

On the sending device, use the known SSH alias and the exact new directory you authorize. This command prepares the receiver, binds its reservation to the source job, sends the folder, and verifies the returned receipt. Repeat it with the same arguments to resume.

~~~sh
kora transfer send ./backup-job --to lab-node --receiver /srv/transfer/backup-job
~~~

For a receiver that an operator has already prepared, use the profile variant below. The profile is a JSON document created by `kora transfer prepare` on the receiving device. It binds the SSH alias, receiving directory and original inventory digest.

~~~sh
kora transfer send ./backup-job ./receiver-profile.json
~~~

The receiver independently reads the incoming files and compares its inventory to the source digest. A dropped connection can reuse matching partial data. Run the same send again after a longer outage. A successful retry checks the contents of a sealed receiver. It preserves the existing copy.

<br />

## Verify and restore

Read every supported entry in the saved job, then restore into a new private directory. Use the original source inventory digest when checking a moved job on another device.

~~~sh
kora transfer verify ./backup-job --expect-sha256 "$INVENTORY_SHA256"
kora transfer restore ./backup-job ./restore-job --expect-sha256 "$INVENTORY_SHA256"
kora transfer verify ./restore-job --expect-sha256 "$INVENTORY_SHA256"
~~~

Restored files are under `restore-job/data`. A successful restore independently re-reads the destination bytes. A changed source, a conflicting job location, an unreadable entry, or an inventory mismatch leaves the job incomplete.

<br />

## Supported data

The inventory covers names, directory structure, regular file bytes, supported in-tree relative links, hard-link relationships between files inside the selected tree, POSIX modes, and modification times to whole seconds on files and directories inside the root. The inventory rejects absolute link targets and targets containing a `..` path component, special files and setuid, setgid or sticky permission bits. It checks link text without reading the target. Restore can represent zero-filled ranges as sparse files on filesystems that support them. SHA-256 verifies logical contents. It does not measure disk allocation or bytes sent over SSH.

The implementation does not preserve ownership, ACLs, arbitrary extended attributes, Finder metadata or a bootable system image. A complete macOS account or disaster-recovery backup needs a backup method that supports its metadata and restores the operating system. A regular folder receipt covers only the requested folder and the features listed above.


<br />

## Acceptance tests

A macOS sender copied synthetic data over SSH to an Ubuntu guest on the same physical machine. An independent program then read the restored files and checked each one against the fixture producer’s expected SHA-256.

| Data | Failure or restore exercised | Observed result |
| --- | --- | --- |
| 10 GB of allocated, compression-resistant data | Interrupted the active SSH connection during the transfer | The same command reconnected on its second attempt. All 130 restored file paths matched. |
| 100 GB of logical data with sparse ranges | Restored with the packaged CLI to a new directory and separately audited a fresh ext4 image | All 515 file paths and all 519 entries matched. Rsync sent 84,357,969 protocol bytes during the sparse transfer. |
| 100 GB of allocated, compression-resistant data | Sent over SSH and restored into a new private Ubuntu folder | Rsync sent 100,024,161,739 protocol bytes. Independent GNU SHA-256 reads matched all ten original files and the combined byte stream. |

The [acceptance record](https://github.com/Krako-Labs/kora-reach/blob/f587475650cab92979ae9ede8781e8c72605e5ca/docs/evidence/transfer-acceptance-20261129.json) includes the expected digests, measured allocation, runtime revisions, and commands to repeat the checks. The [allocated 100 GB record](https://github.com/Krako-Labs/kora-reach/blob/0e3a36f07ec471768c06d38654d59c69e165c32b/docs/evidence/transfer-allocated100-20261129.json) records the transfer, clean restore, independent checksums, and subsequent verification by the current runtime.
