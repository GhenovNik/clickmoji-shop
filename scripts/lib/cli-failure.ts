import { UsPlanError } from './emoji-us-batches';
import { StagedWriteRefused } from './staged-write';

/**
 * The lines a generator CLI prints when it fails (AGE-1465 #2). Both the US expansion and the picture
 * refresh use it, so they report the same way.
 *
 * - An operator error (a bad input, a collision in the plan: UsPlanError) and a refused direct write
 *   (StagedWriteRefused, which says to use scripts/emoji-rebuild-all.sh or --dry-run) carry messages
 *   written for the operator and without file contents, so they are printed as they are.
 * - Anything else is reduced to the error's class name: a library message can echo input text.
 */
export function failureLines(name: string, error: unknown): string[] {
  if (error instanceof UsPlanError || error instanceof StagedWriteRefused) {
    return [`${name}: ${error.message}`];
  }
  return [
    `${name} failed: unexpected error (see the stack trace only locally)`,
    error instanceof Error ? error.name : 'non-error',
  ];
}
