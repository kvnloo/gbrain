import type {BrainEngine} from '../engine.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
export async function readOpCheckpointDoc(tx: Raw, op: string, fingerprint: string): Promise<unknown> {
  const [row] = await tx.executeRaw<{ doc: unknown }>(
    'SELECT completed_keys->0 AS doc FROM op_checkpoints WHERE op = $1 AND fingerprint = $2', [op, fingerprint]);
  if (!row) return null;
  return typeof row.doc === 'string' ? JSON.parse(row.doc) as unknown : row.doc ?? null;
}

/** Previously promoted take row numbers for a page; kept out of future row allocation (#11181). */
export async function listPromotedTakeRowNums(tx: Raw, sourceId: string, pageSlug: string): Promise<number[]> {
  const rows = await tx.executeRaw<{ promoted_row_num: number }>(
    `SELECT DISTINCT promoted_row_num FROM take_proposals
      WHERE source_id = $1 AND page_slug = $2 AND promoted_row_num IS NOT NULL`,
    [sourceId, pageSlug],
  );
  return rows.map(r => Number(r.promoted_row_num)).filter(n => Number.isSafeInteger(n) && n > 0);
}
