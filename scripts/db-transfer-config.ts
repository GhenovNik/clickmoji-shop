export class TransferConfigError extends Error {}

export function readTransferSource(env: Record<string, string | undefined>): string {
  const source = env.DB_TRANSFER_SOURCE_URL?.trim();
  if (!source) throw new TransferConfigError('Set DB_TRANSFER_SOURCE_URL to the source database');
  return source;
}
