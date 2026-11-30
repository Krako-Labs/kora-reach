# KORA Reach for Linux

Use the AI conversation you already use to run approved work on a Linux computer. KORA Reach supplies authenticated file, command and persistent-job tools. Routine work runs locally.

**Status: Linux server developer preview.** This source branch extends the released Mac/CLI project. It does not install a local model, require Docker, or provide Linux desktop control.

## Contents

- [Install and start](#install-and-start) — a normal Linux account and one workspace.
- [Check the connection](#check-the-connection) — read-only diagnostics for the installed node.
- [Connect Web Chat](#connect-web-chat) — the existing conversation stays the interface.
- [Run local work](#run-local-work) — files, tests and persistent jobs.
- [Run as a user service](#run-as-a-user-service) — optional systemd.
- [Build and verify](#build-and-verify) — source checks and an actual package test.
- [Optional mail package](#optional-mail-package) — the separate NAS/mail application.

<br />

## Install and start

For a new ChatGPT Work connection, use [Connect Web Chat](#connect-web-chat). The commands below set up local-only use.

Requirements: Linux, Node.js22.12+, `/bin/bash`, and a normal user account. A source checkout also needs npm to install build dependencies. Keep the extracted package in a permanent directory; the launcher uses that location.

For a prebuilt standalone Linux package:

~~~sh
node scripts/setup-linux.mjs --no-install --dry-run
node scripts/setup-linux.mjs --no-install --allow-execution
"$HOME/.local/share/kora-reach-linux/start.sh"
~~~

For a source checkout, omit `--no-install`. Setup installs the required dependencies and builds the server if needed.

The defaults are:

| Setting | Default |
| --- | --- |
| Workspace | `~/KORA-Workspace` |
| Private installation state | `~/.local/share/kora-reach-linux` |
| Local MCP endpoint | `http://127.0.0.1:3208/mcp` |
| Capability profile | `server` |
| Browser, desktop and Console | Disabled |
| Command execution | Disabled unless `--allow-execution` is supplied |

The initial setup refuses to overwrite an existing installation. The private state must be outside the file workspace. A custom workspace must already exist.

~~~sh
node scripts/setup-linux.mjs \
  --workspace /srv/kora-workspace \
  --state-dir /home/kora/.local/share/kora-reach-linux \
  --port 3210 \
  --allow-execution
~~~

File tools follow the configured workspace policy. Enabled commands use the Linux account's operating-system permissions. The workspace policy does not sandbox a shell command.

<br />

## Check the connection

With the launcher running, open another terminal:

~~~sh
node scripts/doctor-linux.mjs
~~~

For a custom installation:

~~~sh
node scripts/doctor-linux.mjs --state-dir /home/kora/.local/share/kora-reach-linux
~~~

The doctor reads the saved port and state. It checks the live loopback service, authentication rejection, authenticated tool discovery and `reach_preflight`. It reports the server profile, effective policy and available package identity.

The default doctor does not execute commands, create files, start services, change permissions, or expose credentials. A configured workspace is not proof that a particular task can complete.

Packaged previews report the baseline Git revision, whether the source had changes, and the source/compiled-file digests. The metadata is unsigned and remains `verified:false`. A source checkout without a package manifest reports identity as unavailable.

<br />

## Connect Web Chat

The user-facing flow stays:

**Your conversation → authenticated MCP → KORA Reach on Linux → results in the same conversation.**

In an interactive device terminal, `node scripts/setup-work.mjs` reuses a saved endpoint or asks once before publishing a new one. For an explicitly approved, noninteractive setup, this command prepares the remote OAuth connection and a dedicated public Tailscale Funnel. It requires Tailscale sign-in and permission to use Funnel in your tailnet. On Ubuntu it can prepare the Tailscale package. On macOS install and sign in to Tailscale first. The Work wrapper checks the local device identity, authentication, console and file-only policy before publishing. It preserves an existing Serve route. If this device already hosts another service, use a dedicated HTTPS endpoint.

~~~sh
node scripts/setup-work.mjs --public-funnel
~~~

For an existing dedicated HTTPS endpoint, use the command below on Mac or Linux. After the first setup, running the same entry point with no arguments rechecks the saved endpoint. Tagged packages predating this change use their original installer.

~~~sh
node scripts/setup-work.mjs --chatgpt-url https://reach.example.com/mcp
~~~

For a fresh Ubuntu installation, point your approved HTTPS tunnel at `127.0.0.1:3208` on this device. Use its dedicated hostname in this command. The example includes Tailscale as a private recovery connection.

~~~sh
node scripts/setup-linux.mjs --chatgpt-url https://reach.example.com/mcp --with-tailscale
~~~

With `--with-tailscale`, Ubuntu 20.04, 22.04 and 24.04 can install the missing package from Tailscale’s signed APT repository. A working Tailscale connection is reused. A new device may require local administrator access and an account sign-in. While private recovery is pending, setup continues preparing the primary HTTPS connection. Rerun the same command to check both paths. See [Tailscale’s Linux setup](https://tailscale.com/docs/install/linux).

Setup prepares OAuth, creates a device approval key, starts the Reach user service and checks the public MCP endpoint. It uses your existing tunnel. Omit `--with-tailscale` when your installation does not need a private recovery connection. Add `--allow-execution` only for devices where the service account should run shell commands. The prebuilt package also accepts `--no-install`.

1. Follow the link in the setup output to [ChatGPT Plugins](https://chatgpt.com/plugins). Reuse the custom MCP entry if the endpoint is already registered. For a new device, select **+ → Add custom MCP server**, enter the server URL from setup, select **OAuth**, review, create and install.
2. When the device approval form opens, enter the key stored in the private file shown by setup. From a local terminal, `node scripts/setup-work.mjs --copy-approval-key` copies it to the device clipboard. For custom installation state, add the same `--state-dir`. Keep the key on the device and out of chat.
3. In a new **Work** conversation, select the connection and ask it to run `reach_preflight`. Compare `node.id` with the value shown by setup. This identifies the machine that actually answered.

If DNS or the tunnel is still starting, rerun the same command to check the existing installation. Setup preserves its settings and keys. For an older installation, use its existing connector and doctor. Local Codex configuration and desktop-only plugin packages do not complete the Work connection. [OpenAI's custom MCP quickstart](https://developers.openai.com/plugins/quickstart)

Keep the token private. Do not paste it into chat or screenshots. The launcher preserves intentionally configured OAuth settings.

A real ChatGPT Web connection on Ubuntu 24.04 ARM64 completed OAuth authorization, node preflight, command execution, file write and file read-back on November 16, 2026. See the [independently checked web-MCP canary](LINUX_WEB_MCP_CANARY.md). This confirms one ChatGPT session on a controlled VM; a fresh user installation and Claude connector remain unverified. See the [ChatGPT-first design](CHATGPT_FIRST_MCP.md).

<br />

## Run local work

The server profile reuses Reach's file, command, test and persistent-job implementations. It exposes no browser, screen or desktop tools.

Examples to request through a connected conversation:

- “Organize this copied folder and identify duplicate files.”
- “Run this repository's tests and show the actual result.”
- “Run this approved job, keep its status after reconnect, and verify the output file.”

`kora_local_task` calls the local CLI with `--frontier none`. It does not start another model. File organization moves files and reports duplicates without deleting them. Use a disposable copy for a first trial.

| Tool | Purpose |
| --- | --- |
| `stage_new_file` | Save newly generated content in the configured, writable workspace when the requested destination is unavailable. Returns the real path and a content hash. Final delivery remains pending. |
| `deliver_staged_file` | Deliver the staged result after access is granted. Reach checks the receipt and reads the final file back. Repeated requests preserve existing content. |
| `reach_job_start` | Start one approved command with a detached runner. |
| `reach_job_list` | List saved jobs after reconnect. |
| `reach_job_status` | Read the latest background-reconciled state and output. |
| `reach_job_stop` | Stop that job through its runner. |
| `reach_goal_create` | Bind an existing approved job to fixed completion criteria. |
| `reach_goal_status` | Check the job and current file evidence. |
| `reach_goal_record_verification` | Save one verified observation. |

Persistent Goals can record an approved file observation after controller restart. They do not create new plans or repeat an uncertain command. A historical verification receipt remains historical; current status rechecks the file.

Ordinary `exec_command` sessions remain useful for short work. Use durable jobs when work must continue through a controller restart. A full operating-system shutdown still stops local processes.

<br />

## Run as a user service

When a systemd user manager is available, opt in during initial setup:

~~~sh
node scripts/setup-linux.mjs --service user --allow-execution
systemctl --user status kora-reach.service
journalctl --user -u kora-reach.service
~~~

`--no-start` writes the unit and reloads the user manager without enabling or starting it. Setup does not use sudo, change login lingering, create a system service, or replace an existing unit.

The unit uses `KillMode=process` so an approved detached job can survive a controller restart. Stop jobs through Reach before stopping the service when you need those jobs stopped too. User-service behavior after logout depends on the host's user manager.

A NAS vendor's own service manager, ARM64 packaging, and real boot/logout behavior need separate validation.

<br />

## Build and verify

From this source checkout:

~~~sh
npm --prefix apps/reach-node ci --ignore-scripts
npm run check
npm --prefix apps/reach-node run check:server
node scripts/package-linux-preview.mjs --output-dir /absolute/output-directory
~~~

`build:server` compiles in a fresh temporary directory, copies the server assets, and replaces generated `dist` only after compilation succeeds. Desktop helpers from an earlier build are not carried into the server package. Build source checkouts separately from installed runtimes.

The package includes the compiled runtime, production dependencies, CLI, Linux installer and doctor. It does not include Node itself, user state, credentials or mail-container images.

For the opt-in test of the actual generated archive:

~~~sh
KORA_LINUX_TEST_ARCHIVE=/absolute/package.tgz \
  npm --prefix apps/reach-node run test:linux-package
~~~

The test installs into disposable directories, starts the actual packaged server, checks authenticated operations, and exercises controller-crash recovery. It does not operate a user service or a real NAS.

The Linux CI workflow covers Ubuntu22.04/24.04 and Node22/24 when run on GitHub. A workflow definition is not a passing result. Consult the dated verification report for environments actually tested.

<br />

## Optional mail package

The default Linux archive contains the general execution runtime. A combined archive can include the separate mail helper:

~~~sh
node scripts/package-linux-preview.mjs --with-mail --output-dir /absolute/output-directory
~~~

Configure a mail directory only with that combined package or a source checkout containing `apps/reach-mail`:

~~~sh
node scripts/setup-linux.mjs --mail-dir /srv/kora-workspace/mail-instance \
  --workspace /srv/kora-workspace --allow-execution
~~~

Docker is required by the mail server, not by Reach. See `docs/NAS_MAIL_INTEGRATION.md` in the source checkout or combined package. Gulpy remains a separate product using the Reach runtime.


Staging and final delivery require Python 3 with POSIX directory descriptor operations on macOS or Linux. If this helper is unavailable, Reach reports the missing dependency and keeps delivery pending.
