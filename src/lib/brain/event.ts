import type pg from 'pg';
import { mapCitationFailure } from './save.ts';

export type EventInput = {
  kind: string;
  slug?: string;
  payload?: unknown;
  actor?: string;
  sourceVersionId: string;
};

export type EventResult = {
  eventId: string;
  entityId: string | null;
};

async function resolveEntityId(
  client: pg.PoolClient | pg.Client,
  slug: string,
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `SELECT id FROM brain.entities WHERE slug = $1`,
    [slug],
  );
  if (r.rowCount === 0) throw new Error(`entity with slug '${slug}' not found`);
  if ((r.rowCount ?? 0) > 1) throw new Error(`slug '${slug}' is ambiguous across kinds`);
  return r.rows[0]!.id;
}

// The insert moved into brain.append_event_cited (the runtime-operations
// migration); slug
// resolution stays here because it is SELECT-only.
export async function appendEvent(
  client: pg.PoolClient | pg.Client,
  input: EventInput,
): Promise<EventResult> {
  const entityId = input.slug ? await resolveEntityId(client, input.slug) : null;
  let written;
  try {
    written = await client.query<{ event_id: string }>(
      `SELECT brain.append_event_cited($1, $2, $3::jsonb, $4, $5) AS event_id`,
      [
        entityId,
        input.kind,
        JSON.stringify(input.payload ?? null),
        input.actor ?? null,
        input.sourceVersionId,
      ],
    );
  } catch (error) {
    throw mapCitationFailure(error);
  }
  return { eventId: written.rows[0]!.event_id, entityId };
}
