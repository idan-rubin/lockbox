import { parseArgs, type ParseArgsConfig } from 'node:util';
import { z } from 'zod';

// Any UUID the database stores, whatever its version. The database reads capitals as small
// letters, so the commands do the same.
export const uuid = z.guid().transform((id) => id.toLowerCase());

/** The options after the command, or null when the command does not take them as they are. */
export function optionValues(
  commandOptions: NonNullable<ParseArgsConfig['options']>,
  args: readonly string[],
): Record<string, unknown> | null {
  try {
    const { values, tokens } = parseArgs({
      args: [...args],
      options: commandOptions,
      strict: true,
      allowPositionals: false,
      tokens: true,
    });
    // An option given twice would silently keep its last value.
    const seen = new Set<string>();
    for (const token of tokens) {
      if (token.kind !== 'option') continue;
      if (seen.has(token.name) && commandOptions[token.name]?.multiple !== true) return null;
      seen.add(token.name);
    }
    return values;
  } catch {
    return null;
  }
}
