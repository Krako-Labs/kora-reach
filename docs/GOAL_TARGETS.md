# Enroll a goal target on a Reach node

Give a repeated task a short name that identifies its approved device settings. A client submits that name to `reach_goal_reconcile`. Reach reads the local definition and checks the current result each time. An operator enrolls each target once on the device.

- [Browser settings](#browser-settings) for a page or a bounded preference change.
- [Infrastructure checks](#infrastructure-checks) for a registered service, SSH peer, tunnel or domain.
- [Interpret the result](#interpret-the-result) to decide which part of a goal can continue.

<br />

## Browser settings

On a desktop node, use `goal-browser-targets.json` in the node's configured `KRAKO_REACH_STATE_DIR`. Use an explicit local workspace policy. Put the state directory outside restricted workspace roots where possible. With a policy configured, Reach reserves the directory from direct file tools, including in full access mode. The service account must own the state directory and file. Use directory mode `0700` and file mode `0600`. The examples use fictional targets.

```json
{
  "version": 1,
  "targets": {
    "compact-view": {
      "kind": "browser_apply",
      "session": "managed",
      "sourceUrl": "https://settings.example.test/preferences",
      "accountControl": "Signed in as demo owner",
      "expectedControl": "Compact saved",
      "loginControl": "Sign in",
      "fieldName": "density",
      "optionValue": "compact",
      "submitUrl": "https://settings.example.test/preferences/save",
      "saveLabel": "Save"
    }
  }
}
```

The client action is `{"kind":"browser_apply","target":"compact-view"}`. Choose the exact browser profile (`managed` or `existing`), page and account indicator. Use distinct, visible account, login and outcome indicators. The configured URLs are exact, share an origin, and contain no credentials, query or fragment. A write uses one ordinary HTML selection and submit button. It requires the local host-execution grant. Register only reversible, non-sensitive preferences.

Reach checks the selected option and outcome indicator, then reads the saved page again. An unsupported form, missing marker, or ambiguous result remains unverified. A separate `browser_observe` target takes the same profile, page and indicators. It may include `"link":{"name":"Preferences","destinationUrl":"https://settings.example.test/preferences"}` for a link observed in the same origin. Sign-in, permission changes, file uploads and destructive actions are outside these preference recipes.

<br />

## Infrastructure checks

For service checks on macOS or Linux, enroll only the observations you need in `goal-targets.json` in the same private state directory. The node verifies a current host-execution grant before probing a target. The MCP request accepts its alias and check kind. The addresses below are reserved for documentation. Replace them with the exact authorized endpoints.

```json
{
  "version": 1,
  "targets": {
    "example-site": {
      "origin": { "port": 3209, "path": "/health", "service": "example-app" },
      "ssh": { "address": "192.0.2.20", "port": 22 },
      "tunnel": "23772095-29b6-426a-adf0-45819ee6b6dd",
      "dns": {
        "zone": "example.test",
        "expected": ["ns1.example.test", "ns2.example.test"],
        "parent": { "address": "192.0.2.10", "port": 53 },
        "recursive": [{ "address": "198.51.100.20", "port": 53 }]
      }
    }
  }
}
```

| Action kind | What Reach verifies | Local requirement |
| --- | --- | --- |
| `infra_origin_health` | An HTTP GET to the exact **loopback** port and path returns 200 and a JSON body containing the enrolled `service` and `"status":"ok"`. | The application exposes a read-only health endpoint on this node. |
| `infra_ssh_trust` | OpenSSH matches a trusted host public key and completes the key exchange. | `/usr/bin/ssh` and a private `goal-ssh-known_hosts` file alongside the registry. Enroll a host key independently verified through a trusted channel. |
| `infra_tunnel_created` | The local CLI lists the exact registered, active tunnel ID. | A working `cloudflared` install with existing authority to list that tunnel. |
| `infra_tunnel_connected` | The same tunnel has at least one identified connection whose status is active. | Same as above. This is distinct from local origin health and end-to-end Access authentication. |
| `infra_dns_delegation` | The enrolled parent returns the expected NS set and every configured recursive resolver independently agrees. | `/usr/bin/dig`, the correct parent server, and one to three distinct-from-parent recursive endpoints. |

SSH checks use strict host-key checking, a fixed probe username, no identity file, no forwarded agent, and no remote command. A successful key exchange verifies the peer only. An unknown or changed key requires independent confirmation. The tool never accepts it automatically. A tunnel observation calls only `cloudflared tunnel list --id <registered-id> --output json`. Store existing provider credentials using the provider's normal installation process. Keep them out of registry files and goal requests.

<br />

## Interpret the result

- A matching parent delegation plus an older recursive NS set is reported as propagation pending. An authoritative negative answer at the parent, a wrong delegation, and an unavailable resolver have separate results. Agreement covers only the configured sources and the observation time.
- A healthy listener on another port contributes no evidence for the requested service. A registered tunnel with zero live connections leaves the connector step pending.
- A policy change, unavailable target, and missing local tool affect the relevant step. The goal can still check independent authorized steps. An existing goal stays bound to its enrolled target definition. Start a new authorized goal after intentionally retargeting it.
- These checks return fixed observations. DNS writes, remote SSH commands, tunnel creation, authentication tests and publication require separate authorization and independent evidence.
