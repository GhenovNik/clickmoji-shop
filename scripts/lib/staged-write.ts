// The one supported write path of the emoji batch plan (AGE-1465 #11). scripts/emoji-rebuild-all.sh
// runs the three generators on a staged copy of docs/emoji-batches under a writer lock and publishes
// batches/, refresh-ids.json and manifest.json together, or leaves the previous output as it was.
// It sets EMOJI_REBUILD_STAGE=1 for those steps. A generator run on its own would write the real
// folder step by step, so it refuses to write; a --dry-run still previews the plan without writing.
export const STAGED_WRITE_ENV = 'EMOJI_REBUILD_STAGE';

export class StagedWriteRefused extends Error {}

export function assertStagedWrite(env: NodeJS.ProcessEnv = process.env): void {
  if (env[STAGED_WRITE_ENV] !== '1') {
    throw new StagedWriteRefused(
      'writes go only through scripts/emoji-rebuild-all.sh (staged copy, writer lock, publish after every step); nothing was written. Use --dry-run to preview.'
    );
  }
}
