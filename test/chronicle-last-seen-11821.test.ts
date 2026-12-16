/**
 * #11821: chronicle_last_seen / getLastSeen matches source-qualified slugs,
 * source-qualified wikilinks, and exact case-insensitive display names /
 * frontmatter aliases of readable entity pages, without substring/prefix leaks
 * or read-policy bypasses. chronicle_last_seen and chronicle_day also accept
 * per-call source_id / all_sources through resolveRequestedScope.
 *
 * PGLite in-memory ($0). Synthetic placeholders only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;

const chronicle_last_seen = operations.find(o => o.name === 'chronicle_last_seen')!;
const chronicle_day = operations.find(o => o.name === 'chronicle_day')!;

function ctxOf(overrides: Partial<OperationContext> = {}): OperationContext {
  return {
    engine: engine as any,
    config: { engine: 'pglite', database_path: ':memory:' } as any,
    logger: { info() {}, warn() {}, error() {}, debug() {} } as any,
    dryRun: false,
    remote: false,
    sourceId: 'default',
    ...overrides,
  } as OperationContext;
}

async function insertPage(opts: {
  slug: string;
  type: string;
  title: string;
  sourceId?: string;
  effectiveDate?: string | null;
  frontmatter?: Record<string, unknown>;
  visibility?: string;
}): Promise<number> {
  const fm = opts.visibility ? { ...(opts.frontmatter ?? {}), visibility: opts.visibility } : (opts.frontmatter ?? {});
  const rows = await engine.executeRaw<{ id: number }>(
    `INSERT INTO pages (source_id, slug, type, title, effective_date, frontmatter)
     VALUES ($1, $2, $3, $4, $5::timestamptz, $6::text::jsonb)
     RETURNING id`,
    [
      opts.sourceId ?? 'default',
      opts.slug,
      opts.type,
      opts.title,
      opts.effectiveDate ?? null,
      JSON.stringify(fm),
    ],
  );
  return rows[0]!.id;
}

async function insertEvent(opts: {
  depthId: number;
  eventSlug: string;
  date: string;
  who: string[];
  sourceId?: string;
  summary?: string;
}): Promise<void> {
  const eventId = await insertPage({
    slug: opts.eventSlug,
    type: 'event',
    title: opts.summary ?? opts.eventSlug,
    sourceId: opts.sourceId,
    effectiveDate: `${opts.date}T12:00:00Z`,
    frontmatter: { event: { who: opts.who, kind: 'meeting' } },
  });
  await engine.executeRaw(
    `INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id)
     VALUES ($1, $2::date, $3, $4, '', $5)`,
    [opts.depthId, opts.date, `life-chronicle:event:${opts.eventSlug}`, opts.summary ?? opts.eventSlug, eventId],
  );
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

afterAll(async () => {
  await engine.disconnect();
});

describe('#11821 chronicle_last_seen who matching', () => {
  test('matches plain display name and alias case-insensitively without substring leaks', async () => {
    const meetingId = await insertPage({ slug: 'meetings/acme-example-sync', type: 'meeting', title: 'Acme Sync' });
    await insertPage({
      slug: 'people/alice-example',
      type: 'person',
      title: 'Alice Example',
      frontmatter: { aliases: ['Ally'] },
    });

    // Non-matching longer display name and alias prefixes must NOT match.
    await insertEvent({ depthId: meetingId, eventSlug: 'life/events/2026-06-15-001', date: '2026-06-15', who: ['Alice Example Jr', 'Allyson'] });
    const miss = await chronicle_last_seen.handler(ctxOf(), { entity: 'people/alice-example', asof: '2026-06-30' }) as any;
    expect(miss.last_date).toBeNull();

    // Exact display name (different case + outer whitespace) matches.
    await insertEvent({ depthId: meetingId, eventSlug: 'life/events/2026-06-10-001', date: '2026-06-10', who: [' alice example '] });
    const byTitle = await chronicle_last_seen.handler(ctxOf(), { entity: 'people/alice-example', asof: '2026-06-30' }) as any;
    expect(byTitle.last_date).toBe('2026-06-10');
    expect(byTitle.last_event_slug).toBe('life/events/2026-06-10-001');

    // Exact alias matches and wins when newer.
    await insertEvent({ depthId: meetingId, eventSlug: 'life/events/2026-06-12-001', date: '2026-06-12', who: ['ALLY'] });
    const byAlias = await chronicle_last_seen.handler(ctxOf(), { entity: 'people/alice-example', asof: '2026-06-30' }) as any;
    expect(byAlias.last_date).toBe('2026-06-12');
    expect(byAlias.last_event_slug).toBe('life/events/2026-06-12-001');
  });

  test('matches source-qualified slugs and wikilinks without prefix collisions', async () => {
    const meetingId = await insertPage({ slug: 'meetings/acme-example-chat', type: 'meeting', title: 'Chat Sync' });
    await insertPage({ slug: 'people/bob-example', type: 'person', title: 'Bob Example' });

    // Prefix slug with source qualifier must NOT match.
    await insertEvent({
      depthId: meetingId,
      eventSlug: 'life/events/2026-06-20-001',
      date: '2026-06-20',
      who: ['chat-app:people/bob-example-2', '[[chat-app:people/bob-example-2|Bob 2]]'],
    });
    const miss = await chronicle_last_seen.handler(ctxOf(), { entity: 'people/bob-example', asof: '2026-06-30' }) as any;
    expect(miss.last_date).toBeNull();

    // Source-qualified plain slug matches.
    await insertEvent({
      depthId: meetingId,
      eventSlug: 'life/events/2026-06-14-001',
      date: '2026-06-14',
      who: ['chat-app:people/bob-example'],
    });
    const byQualified = await chronicle_last_seen.handler(ctxOf(), { entity: 'people/bob-example', asof: '2026-06-30' }) as any;
    expect(byQualified.last_date).toBe('2026-06-14');

    // Source-qualified wikilink with label matches and wins when newer.
    await insertEvent({
      depthId: meetingId,
      eventSlug: 'life/events/2026-06-18-001',
      date: '2026-06-18',
      who: ['[[chat-app:people/bob-example|Bob]]'],
    });
    const byQualifiedLink = await chronicle_last_seen.handler(ctxOf(), { entity: 'people/bob-example', asof: '2026-06-30' }) as any;
    expect(byQualifiedLink.last_date).toBe('2026-06-18');
    expect(byQualifiedLink.last_event_slug).toBe('life/events/2026-06-18-001');
  });
});

describe('#11821 source_id / all_sources scoping and read-policy boundaries', () => {
  test('local callers can widen to isolated chat sources while remote callers stay strictly inside their grant and privacy boundary', async () => {
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('chat-source', 'Chat Source') ON CONFLICT (id) DO NOTHING`);
    await insertPage({ slug: 'people/alice-example', type: 'person', title: 'Alice Example', sourceId: 'default' });
    const chatThreadId = await insertPage({ slug: 'chats/acme-example-thread', type: 'meeting', title: 'Chat Thread', sourceId: 'chat-source' });
    await insertEvent({
      depthId: chatThreadId,
      eventSlug: 'life/events/2026-06-21-001',
      date: '2026-06-21',
      who: ['Alice Example'],
      sourceId: 'chat-source',
      summary: 'Chat check-in with Alice',
    });

    // Default single-source scope omits isolated chat-source.
    const defaultSeen = await chronicle_last_seen.handler(ctxOf({ remote: false, sourceId: 'default' }), { entity: 'people/alice-example', asof: '2026-06-30' }) as any;
    expect(defaultSeen.last_date).toBeNull();
    const defaultDay = await chronicle_day.handler(ctxOf({ remote: false, sourceId: 'default' }), { date: '2026-06-21' }) as any[];
    expect(defaultDay).toEqual([]);

    // Local all_sources=true spans both default (entity title) and chat-source (event).
    const allSeen = await chronicle_last_seen.handler(ctxOf({ remote: false, sourceId: 'default' }), { entity: 'people/alice-example', asof: '2026-06-30', all_sources: true }) as any;
    expect(allSeen.last_date).toBe('2026-06-21');
    expect(allSeen.last_event_slug).toBe('life/events/2026-06-21-001');

    // Local source_id="chat-source" finds the chat-source day event.
    const chatDay = await chronicle_day.handler(ctxOf({ remote: false, sourceId: 'default' }), { date: '2026-06-21', source_id: 'chat-source' }) as any[];
    expect(chatDay.map(r => r.event_slug)).toEqual(['life/events/2026-06-21-001']);

    // Passing both source_id and all_sources is rejected.
    await expect(
      chronicle_last_seen.handler(ctxOf({ remote: false, sourceId: 'default' }), { entity: 'people/alice-example', source_id: 'chat-source', all_sources: true }),
    ).rejects.toThrow(/pass either source_id or all_sources/i);

    // Remote caller stays confined to its grant even with all_sources=true, and out-of-grant source_id is denied.
    const remoteAll = await chronicle_last_seen.handler(ctxOf({ remote: true, sourceId: 'default' }), { entity: 'people/alice-example', asof: '2026-06-30', all_sources: true }) as any;
    expect(remoteAll.last_date).toBeNull();
    await expect(
      chronicle_last_seen.handler(ctxOf({ remote: true, sourceId: 'default' }), { entity: 'people/alice-example', source_id: 'chat-source' }),
    ).rejects.toThrow(/outside your granted sources/i);

    // Private entity page title must NOT leak via display-name matching to a remote caller.
    await insertPage({ slug: 'people/private-example', type: 'person', title: 'Secret Display Name', sourceId: 'default', visibility: 'private' });
    const pubMeetingId = await insertPage({ slug: 'meetings/public-sync', type: 'meeting', title: 'Public Sync', sourceId: 'default', visibility: 'world' });
    await insertEvent({ depthId: pubMeetingId, eventSlug: 'life/events/2026-06-22-001', date: '2026-06-22', who: ['Secret Display Name'], sourceId: 'default' });
    const localPriv = await chronicle_last_seen.handler(ctxOf({ remote: false, sourceId: 'default' }), { entity: 'people/private-example', asof: '2026-06-30' }) as any;
    expect(localPriv.last_date).toBe('2026-06-22');
    const remotePriv = await chronicle_last_seen.handler(ctxOf({ remote: true, sourceId: 'default' }), { entity: 'people/private-example', asof: '2026-06-30' }) as any;
    expect(remotePriv.last_date).toBeNull();
  });
});
