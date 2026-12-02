/**
 * Conservative authentication defaults for autonomous child processes.
 *
 * This is an environment guard, not a shell sandbox. A command can explicitly
 * replace these settings, invoke a helper directly, or open a browser. Use the
 * typed authentication tools for bounded, observable authentication probes.
 * Nothing here changes the owner's Git configuration or credential store.
 */
const protectedEnvironment = /^(?:GIT_CONFIG_(?:PARAMETERS|COUNT|KEY_\d+|VALUE_\d+)|GIT_TRACE(?:_.*)?|GIT_CURL_VERBOSE|GCM_TRACE(?:_.*)?|GIT_TERMINAL_PROMPT|GIT_ASKPASS|GIT_SSH|GIT_SSH_COMMAND|GIT_SSH_VARIANT|SSH_ASKPASS|SSH_ASKPASS_REQUIRE|GCM_INTERACTIVE|GCM_GUI_PROMPT|GH_PROMPT_DISABLED)$/i;

function gitSshCommand() {
  // Resolve Windows OpenSSH from the host process, never a request override.
  // Fail closed if an unusual system path cannot be quoted safely for Git's
  // shell. The owner can use an explicitly approved route in a typed tool.
  let executable = "/usr/bin/ssh";
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || "C:/Windows";
    if (!/^[A-Za-z]:[\\/][A-Za-z0-9 _./\\-]+$/.test(systemRoot)) {
      throw new Error("AUTH_INTERACTIVE_REQUIRED: no safe Windows OpenSSH path");
    }
    executable = '"' + systemRoot.replaceAll("\\", "/").replace(/\/$/, "") + '/System32/OpenSSH/ssh.exe"';
  }
  return [
    executable, "-F", "none", "-T",
    "-oBatchMode=yes",
    "-oStrictHostKeyChecking=yes",
    "-oUpdateHostKeys=no",
    "-oConnectTimeout=10",
    "-oConnectionAttempts=1",
    "-oNumberOfPasswordPrompts=0",
    "-oIdentityAgent=none",
    "-oAddKeysToAgent=no",
    "-oPreferredAuthentications=publickey",
    "-oIdentitiesOnly=yes",
    "-oIdentityFile=~/.ssh/id_ed25519",
    "-oIdentityFile=~/.ssh/id_ecdsa",
    "-oIdentityFile=~/.ssh/id_rsa",
    "-oPubkeyAcceptedKeyTypes=ssh-ed25519,ecdsa-sha2-nistp256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521,rsa-sha2-512,rsa-sha2-256",
    "-oPKCS11Provider=none",
    "-oIgnoreUnknown=UseKeychain,SecurityKeyProvider",
    "-oSecurityKeyProvider=none",
    "-oUseKeychain=no",
    "-oForwardAgent=no",
    "-oForwardX11=no",
    "-oClearAllForwardings=yes",
    "-oControlMaster=no",
    "-oControlPath=none",
    "-oPermitLocalCommand=no",
  ].join(" ");
}

/**
 * Apply noninteractive defaults after inherited and request environment values.
 * No request environment field can turn this default into interactive mode.
 *
 * Git's config environment has higher precedence than repository/global
 * helpers. An empty credential.helper resets the entire inherited helper list;
 * GIT_TERMINAL_PROMPT alone would still run GUI-capable credential helpers.
 * Empty, present askpass values also suppress configured askpass fallback.
 */
export function buildNonInteractiveEnvironment(base = process.env, overrides = {}) {
  const env = { ...base, ...overrides };
  // Windows environment names are case-insensitive; remove every spelling.
  for (const key of Object.keys(env)) {
    if (protectedEnvironment.test(key)) delete env[key];
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    GCM_INTERACTIVE: "0",
    GCM_GUI_PROMPT: "0",
    GCM_TRACE_SECRETS: "0",
    GH_PROMPT_DISABLED: "1",
    // Git 2.25 (Ubuntu 20.04) predates GIT_CONFIG_COUNT. These fixed legacy
    // parameters provide the same reset there. Never interpolate caller values.
    GIT_CONFIG_PARAMETERS: "'credential.helper=' 'credential.interactive=false' 'core.askPass='",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    GIT_CONFIG_KEY_1: "credential.interactive",
    GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "core.askPass",
    GIT_CONFIG_VALUE_2: "",
    GIT_SSH_VARIANT: "ssh",
    // Do not contact an SSH agent: a confirmation-constrained agent/key provider
    // can show a GUI even when ssh itself uses BatchMode.
    GIT_SSH_COMMAND: gitSshCommand(),
  };
}
