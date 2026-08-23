import type pg from 'pg';
import { EXIT_ERROR, isRosterError, RosterError } from '../errors.ts';
import { findCandidates, type Candidate, type CreateSafety } from './dedup.ts';

export type FactInput = {
  key: string;
  value: unknown;
};

export type SaveInput = {
  kind: string;
  slug: string;
  title?: string;
  fields: FactInput[];
  source?: string;
  confidence?: number;
  actor?: string;
  sourceVersionId: string;
};

export type SaveResult = {
  entityId: string;
  created: boolean;
  factIds: string[];
  create_safety: CreateSafety;
  candidates: Candidate[];
};

export type CitationInvalidReason = 'missing' | 'unknown-version' | 'not-structured-record';

// The runtime-operations migration raises three DISTINCT stable SQLSTATEs from both
// the insert-only
// trigger and each broker guard, so the citation failure is classified without
// string-matching a message. Anything else is not a citation failure and keeps
// its own identity.
const CITATION_SQLSTATES: Readonly<Record<string, CitationInvalidReason>> = {
  RBC01: 'missing',
  RBC02: 'unknown-version',
  RBC03: 'not-structured-record',
};

export function citationInvalid(reason: CitationInvalidReason): RosterError {
  return new RosterError({
    header: 'Brain citation rejected',
    body: 'A semantic Brain write must cite an immutable structured-record source version.',
    remedy: "Mint one with 'roster brain ingest' and pass its source version id as --source-version.",
    exitCode: EXIT_ERROR,
    code: 'BRAIN_CITATION_INVALID',
    details: { reason },
  });
}

export function mapCitationFailure(error: unknown): unknown {
  if (isRosterError(error)) return error;
  const code = (error as { code?: unknown }).code;
  if (typeof code !== 'string') return error;
  const reason = CITATION_SQLSTATES[code];
  return reason === undefined ? error : citationInvalid(reason);
}

// The entity upsert and the fact inserts moved into brain.save_entity_cited
// (the runtime-operations migration): the runtime role holds no INSERT on
// entities/facts at all, so
// the citation and the ON CONFLICT semantics are the database's. The dedup read
// stays here — it is SELECT-only and unaffected by the withheld INSERT — and
// still runs after the write, against the returned id.
export async function saveEntity(
  client: pg.PoolClient | pg.Client,
  input: SaveInput,
): Promise<SaveResult> {
  const fields = input.fields.map((field) => ({ key: field.key, value: field.value ?? null }));
  let written;
  try {
    written = await client.query<{ entity_id: string; created: boolean; fact_ids: string[] | null }>(
      `SELECT entity_id, created, fact_ids
         FROM brain.save_entity_cited($1, $2, $3, $4::jsonb, $5, $6, $7, $8)`,
      [
        input.kind,
        input.slug,
        input.title ?? null,
        JSON.stringify(fields),
        input.source ?? null,
        input.confidence ?? null,
        input.actor ?? null,
        input.sourceVersionId,
      ],
    );
  } catch (error) {
    throw mapCitationFailure(error);
  }
  const row = written.rows[0]!;
  const id = row.entity_id;
  const factIds = row.fact_ids ?? [];
  const dedup = await findCandidates(client, input.kind, input.slug, input.title, id);
  const create_safety = row.created ? dedup.create_safety : 'exists';
  return {
    entityId: id,
    created: row.created,
    factIds,
    create_safety,
    candidates: dedup.candidates,
  };
}
