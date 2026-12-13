import { text } from 'node:stream/consumers';
import { z } from 'zod';
import type { SeedTenant } from './backends.js';

const MIN_KEY_LENGTH = 32;
const key = z.string().min(MIN_KEY_LENGTH);
const seedSchema = z
  .array(
    z.object({
      // PostgreSQL returns UUIDs in lowercase. Compare the same spelling on every rerun.
      tenantId: z.guid().transform((id) => id.toLowerCase()),
      publicKey: key,
      secretKey: key,
      mode: z.string().optional(),
    }),
  )
  .min(1);

/** The seed JSON: LOCKBOX_SEED when set, otherwise standard input. */
export async function readSeedSource(
  env: NodeJS.ProcessEnv,
  stdin: NodeJS.ReadableStream,
): Promise<string> {
  return env.LOCKBOX_SEED || (await text(stdin));
}

function expectedOf(field: PropertyKey): string {
  if (field === 'tenantId') return 'a UUID';
  if (field === 'mode') return 'a string';
  return `a string of at least ${MIN_KEY_LENGTH} characters`;
}

function seedProblem([entry, field]: readonly PropertyKey[]): string {
  if (entry === undefined) {
    return 'expected a non-empty JSON array of {tenantId,publicKey,secretKey,mode?}';
  }
  if (field === undefined) return `entry ${String(entry)} must be an object`;
  return `entry ${String(entry)} ${String(field)} must be ${expectedOf(field)}`;
}

/**
 * Reads the tenants out of the seed JSON. The seed carries secret keys, so an error names the
 * entry and the field and never repeats what it read.
 */
export function parseSeed(raw: string): SeedTenant[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The parser's own message quotes the text around the error.
    throw new Error('The seed is not valid JSON');
  }
  const seed = seedSchema.safeParse(parsed);
  if (!seed.success) {
    const problems = seed.error.issues.map((issue) => seedProblem(issue.path));
    throw new Error(`Invalid seed: ${problems.join('; ')}`);
  }
  return seed.data;
}
