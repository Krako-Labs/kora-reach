# Work onboarding and recovery verification

These checks use private workspaces and synthetic data on macOS and Ubuntu. The branch targets the remote custom MCP connection in ChatGPT Work.

| Scenario | What the check established |
| --- | --- |
| Fresh Mac desktop and file-only server profiles | Two isolated installs completed OAuth dynamic client registration and PKCE. Each rejected an anonymous request, wrote and re-read Unicode bytes, and retained its device ID, keys and token on a repeat setup. Only the desktop profile exposed desktop discovery. The test uses a private HTTPS endpoint. |
| Fresh Ubuntu 24.04 ARM64 server | Two independent OAuth clients completed authenticated operations on a private HTTPS fixture. A real service restart retained the device ID. Three reads of a 29-byte file matched the source hash. |
| Ubuntu cold boot with delayed DNS | The shipped user service started after the guest rebooted. The fixture returned six negative DNS responses before the endpoint recovered. An authenticated copy and read-back succeeded without another command after boot. [Recorded observations](linux-cold-boot-20261129.json) |
| Browser transport loss | An authenticated MCP test with real Chrome interrupted the first read and recovered the exact control in the authorized account. A different account remained unverified. The recovery issued no browser input. |
| File delivery after a denial | A generated output was staged inside the allowed workspace. An authorized final delivery was independently read and verified. Concurrent duplicate calls left one result. A pre-existing file with different bytes was preserved. |
| Field-only edit in real Chrome | An authenticated client changed a selection on a local synthetic draft. Reading the live value verified the requested change. An identically titled draft at another URL did not verify. The test recorded zero file-picker events and zero form uploads. A recognized file input, its label and a retyped input returned a host handoff before input dispatch. |
| Repeated browser upload handoff | Eight concurrent authenticated calls for the same draft, account, session and named file hashes produced one instruction to ask the browser host. A separate run killed the first Node process with SIGKILL, started a fresh process on the same private state, and confirmed the same pending marker without a second handoff. Read-only status created no checkpoint or browser request. A recorded denial stayed closed. |
| Work conversation with an existing Ubuntu connection | A real Work call identified the previously installed Ubuntu node. It wrote a fresh 29-byte canary in the admitted workspace and read it back. This observation covers the existing installation. |

## Acceptance still requiring a real client

The tests exercise the candidate service, its authentication and its recovery. The real Work observation uses a previously registered connector. A fresh registration of this candidate in the signed-in Work interface, its platform consent screen, and a subsequent new Work conversation remain release checks. Hosted Tailscale Funnel activation on a new account is also unverified. The upload test coordinates Reach clients. It does not measure how the signed-in browser host stores a real website’s **Always allow** preference. The PR does not change a production connector or publish a release.

## Repeat the checks

The root suite includes the Work route, Linux packaging, and private Mac installation tests. The node suite includes the real Chrome read recovery, scoped preflight, OAuth, staging, and final delivery. The Linux archive integration test runs on Linux with an actual packed archive.

~~~sh
npm run check
npm --prefix apps/reach-node run check:ci
~~~
