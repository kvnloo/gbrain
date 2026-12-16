/**
 * #10998: caller `remember` saves that end `preparation_stalled` are counted by
 * doctor `lost_caller_writes`, retain their intent across receipt compaction
 * until a later write covers them, and are listed and replayed by
 * `gbrain repair failed-writes`. Owner-produced `preparation_stalled` writes
 * stay out of `lost_caller_writes` and `failed-writes` and still compact.
 *
 * PGLite in-memory ($0).
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { submitRememberMutation } from '../src/core/persistence/memory-mutations.ts';
import { compactWriteReceipts } from '../src/core/persistence/journal.ts';
import { declarePersistenceProtocol } from '../src/core/persistence/protocol.ts';
import { failedWritesRepair, lostCallerWrites } from '../src/core/repair/failed-writes.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { lostCallerWritesCheck } from '../src/commands/doctor/checks/persistence-requests.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { durableGitRepo } from './helpers/git-publication.ts';

const gitRoot = ({ root }: { root: string }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); };
const logger = { info() {}, warn() {}, error() {} };

test('#10998 preparation_stalled remember is counted by doctor, kept by compaction, and replayed by repair failed-writes', () => managedBrain(async ({ engine, ctx, root }) => {
  const slug = 'people/alice-example';
  await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(), content: '---\ntype: person\ntitle: Alice Example\n---\n\nAlice works at Acme Example.\n' } });
  const file = join(root, `${slug}.md`);
  const cleanFile = readFileSync(file, 'utf8');
  // Trigger a real caller remember admission so its stored intent and authority match production shape, then mark it preparation_stalled.
  writeFileSync(file, `${cleanFile}\nLocal drift.\n`);
  await submitRememberMutation(ctx, { fact: 'Alice Example prefers Tuesday reviews', entity: slug, provenance: 'test', visibility: 'world' }).catch(() => null);
  writeFileSync(file, cleanFile);

  const [stalledRow] = await engine.executeRaw<{ id: string }>("SELECT id::text FROM persistence_requests WHERE operation='remember' ORDER BY sequence DESC LIMIT 1");
  expect(stalledRow?.id).toBeTruthy();

  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.executeRaw(
      `UPDATE persistence_requests
       SET state='failed', error_code='preparation_stalled', error_message='Preparation timed out after 3 attempts',
           completed_at = now() - interval '10 days'
       WHERE id=$1::uuid`,
      [stalledRow!.id],
    );
  });

  // 1. Doctor lost_caller_writes counts the stalled remember with reason preparation_stalled.
  const lost = await lostCallerWrites(engine, ['default']);
  expect(lost.lost).toEqual([{ source_id: 'default', operation: 'remember', reason: 'preparation_stalled', count: 1 }]);
  const check = await lostCallerWritesCheck(engine, ['default']);
  expect(check.status).toBe('warn');
  expect(check.details).toMatchObject({ count: 1, compacted_unreplayable: 0 });
  expect(check.message).toContain('1 failed preparation_stalled');

  // 2. Receipt compaction retains the intent while the stalled remember is unresolved.
  await compactWriteReceipts(engine, 1);
  const [afterCompact] = await engine.executeRaw<{ compacted: boolean; intent: Record<string, unknown> | null }>(
    'SELECT compacted, intent FROM persistence_requests WHERE id=$1::uuid', [stalledRow!.id]);
  expect(afterCompact?.compacted).toBe(false);
  expect(afterCompact?.intent?.entity_slug).toBe(slug);
  expect(afterCompact?.intent?.fact).toBe('Alice Example prefers Tuesday reviews');

  // 3. Preview lists the stalled remember and apply replays it onto the page.
  const scope = await resolveRepairScope(engine, 'default');
  const preview = await (await repairRunner(engine, { apply: false, logger })).run('failed-writes', scope, { explicit: true, sourceFlag: 'default' });
  expect(preview.affected).toBe(1);
  expect((preview.listing ?? []).map(entry => entry.class)).toEqual(['replay']);
  const expectHash = preview.apply_command.split('--expect ')[1];
  expect(expectHash).toBeTruthy();

  const applied = await (await repairRunner(engine, { apply: true, logger })).run('failed-writes', scope, { explicit: true, sourceFlag: 'default', expect: expectHash });
  expect(applied.affected).toBe(1);
  expect(readFileSync(file, 'utf8')).toContain('Alice Example prefers Tuesday reviews');

  // 4. After replay commits, doctor clears to ok.
  const cleared = await lostCallerWritesCheck(engine, ['default']);
  expect(cleared.status).toBe('ok');
  expect(cleared.details).toMatchObject({ count: 0 });
}, { setup: gitRoot }), 120_000);

test('#10998 a later caller retry allows compaction, while owner-produced stalls stay out of lost_caller_writes and compact', () => managedBrain(async ({ engine, ctx, root }) => {
  // 1. A stalled remember whose caller later retries with the same intent clears and compacts.
  const slug = 'people/bob-example';
  await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(), content: '---\ntype: person\ntitle: Bob Example\n---\n\nBob works at Acme Example.\n' } });
  const file = join(root, `${slug}.md`);
  const cleanFile = readFileSync(file, 'utf8');
  const params = { fact: 'Bob Example prefers morning standups', entity: slug, provenance: 'test', visibility: 'world' };
  writeFileSync(file, `${cleanFile}\nLocal drift.\n`);
  await submitRememberMutation(ctx, { ...params, request_id: randomUUID() }).catch(() => null);
  writeFileSync(file, cleanFile);
  const [stalledRow] = await engine.executeRaw<{ id: string }>("SELECT id::text FROM persistence_requests WHERE operation='remember' ORDER BY sequence DESC LIMIT 1");
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.executeRaw(
      `UPDATE persistence_requests
       SET state='failed', error_code='preparation_stalled', completed_at = now() - interval '10 days'
       WHERE id=$1::uuid`,
      [stalledRow!.id],
    );
  });
  await compactWriteReceipts(engine, 1);
  expect((await engine.executeRaw<{ compacted: boolean }>('SELECT compacted FROM persistence_requests WHERE id=$1::uuid', [stalledRow!.id]))[0]?.compacted).toBe(false);

  // Caller retries the same remember and it commits -> doctor clears and compaction can now compact the old failed receipt.
  await submitRememberMutation(ctx, { ...params, request_id: randomUUID() });
  expect((await lostCallerWritesCheck(engine, ['default'])).status).toBe('ok');
  await compactWriteReceipts(engine, 1);
  expect((await engine.executeRaw<{ compacted: boolean }>('SELECT compacted FROM persistence_requests WHERE id=$1::uuid', [stalledRow!.id]))[0]?.compacted).toBe(true);

  // 2. Owner-produced put_page (intent.kind set, pre-publication failure with no effects) stays out of lost_caller_writes & failed-writes and compacts.
  const noteSlug = 'notes/acme-example';
  await submitPageMutation(ctx, { operation: 'put_page', params: { slug: noteSlug, request_id: randomUUID(), content: '---\ntype: note\ntitle: Acme Example\n---\n\nInitial note.\n' } });
  const noteFile = join(root, `${noteSlug}.md`);
  writeFileSync(noteFile, `${readFileSync(noteFile, 'utf8')}\nLocal drift.\n`);
  await submitPageMutation(ctx, { operation: 'put_page', params: { slug: noteSlug, request_id: randomUUID(), content: '---\ntype: note\ntitle: Acme Example\n---\n\nOwner sync update.\n' } }).catch(() => null);
  const [ownerPut] = await engine.executeRaw<{ id: string }>("SELECT id::text FROM persistence_requests WHERE operation='put_page' AND slug=$1 ORDER BY sequence DESC LIMIT 1", [noteSlug]);
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await tx.executeRaw(
      `UPDATE persistence_requests
       SET state='failed', error_code='preparation_stalled',
           intent = jsonb_set(intent, '{kind}', '"managed_sync_import"'::jsonb),
           completed_at = now() - interval '10 days'
       WHERE id=$1::uuid`,
      [ownerPut!.id],
    );
  });
  expect((await lostCallerWrites(engine, ['default'])).lost).toEqual([]);
  const [{ brain_id }] = await engine.executeRaw<{ brain_id: string }>('SELECT brain_id FROM persistence_brain WHERE singleton=1');
  const plan = await failedWritesRepair.plan(engine, { brain_id, source_ids: ['default'] }, null, { apply: false });
  expect(plan.items).toEqual([]);
  expect(plan.listing ?? []).toEqual([]);
  await compactWriteReceipts(engine, 1);
  expect((await engine.executeRaw<{ compacted: boolean }>('SELECT compacted FROM persistence_requests WHERE id=$1::uuid', [ownerPut!.id]))[0]?.compacted).toBe(true);

  // 3. The compacted preparation_stalled remember from (1) is counted under compacted_unreplayable.
  const check = await lostCallerWritesCheck(engine, ['default']);
  expect(check.status).toBe('ok');
  expect(check.details).toMatchObject({ count: 0, compacted_unreplayable: 1 });
}, { setup: gitRoot }), 120_000);
