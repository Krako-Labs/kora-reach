/**
 * Environment guard only, not a sandbox for arbitrary commands.
 * Applies safe authentication defaults after all supplied environment values.
 */
export function buildNonInteractiveEnvironment(
  base?: NodeJS.ProcessEnv,
  overrides?: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv;
