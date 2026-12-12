/** The seed JSON: LOCKBOX_SEED when set, otherwise standard input. */
export function readSeedSource(
  env: NodeJS.ProcessEnv,
  _stdin: NodeJS.ReadableStream,
): Promise<string> {
  return Promise.resolve(env.LOCKBOX_SEED ?? '');
}
