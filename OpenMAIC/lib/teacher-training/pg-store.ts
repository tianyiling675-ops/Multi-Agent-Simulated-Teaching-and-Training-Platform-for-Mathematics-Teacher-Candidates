import { emptyState, type TrainingState } from './contracts';
import type { SessionStorageOptions, TrainingStore } from './store';
import { encodeRecords, decodeRecords, isRecordStorage, recordHeader } from './record-storage';
import { emptyFaceEvidence, type FaceEvidence } from './face-evidence';

export interface TrainingQueryable {
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{
    rows: { body?: unknown; owner_body?: unknown; kind?: string; record_id?: string }[];
  }>;
}
export type TrainingTransaction = <T>(
  body: (queryable: TrainingQueryable) => Promise<T>,
) => Promise<T>;

export async function ensureTrainingSchema(db: TrainingQueryable) {
  await db.query(`CREATE TABLE IF NOT EXISTS teacher_training_owners (
    owner_id TEXT PRIMARY KEY, body JSONB NOT NULL
  )`);
  await db.query(
    `CREATE TABLE IF NOT EXISTS teacher_training_records (owner_id TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL, body JSONB NOT NULL, PRIMARY KEY(owner_id,kind,record_id))`,
  );
  await db.query(
    `CREATE TABLE IF NOT EXISTS teacher_training_face_evidence (owner_id TEXT NOT NULL, session_id TEXT NOT NULL, body JSONB NOT NULL, PRIMARY KEY(owner_id,session_id))`,
  );
  await db.query(
    `CREATE INDEX IF NOT EXISTS teacher_training_student_work ON teacher_training_records (((body->>'workAt')::bigint)) WHERE kind='studentRuntimes' AND body->>'pending'='true'`,
  );
  await db.query(
    `CREATE INDEX IF NOT EXISTS teacher_training_task_work ON teacher_training_records (((body->>'workAt')::bigint)) WHERE kind='classroomTasks' AND body->>'pending'='true'`,
  );
  await db.query(
    `CREATE INDEX IF NOT EXISTS teacher_training_assistant_work ON teacher_training_records (((body->>'workAt')::bigint)) WHERE kind='assistantCoaches' AND body->>'pending'='true'`,
  );
  await db.query(`CREATE TABLE IF NOT EXISTS teacher_training_student_journal (
    owner_id TEXT NOT NULL, session_id TEXT NOT NULL, revision BIGINT NOT NULL,
    body JSONB NOT NULL, PRIMARY KEY(owner_id, session_id, revision)
  )`);
}

/** Record writes and migrations share the existing per-owner transaction lock. */
export class PgTrainingStore implements TrainingStore {
  constructor(
    private db: TrainingQueryable,
    private transaction: TrainingTransaction,
  ) {}
  async readStudentHistory(
    ownerId: string,
    sessionId: string,
    after = 0,
    limit = 200,
    through = Number.MAX_SAFE_INTEGER,
  ) {
    const result = await this.db.query(
      'SELECT body FROM teacher_training_student_journal WHERE owner_id=$1 AND session_id=$2 AND revision>$3 AND revision<=$4 ORDER BY revision LIMIT $5',
      [ownerId, sessionId, after, through, Math.min(500, Math.max(1, limit))],
    );
    return result.rows.map(
      (row) => row.body as import('./student-runtime-contracts').StudentTransition,
    );
  }
  async listStudentWork(now: number) {
    const result = await this.db.query(
      `SELECT jsonb_build_object('ownerId',owner_id,'sessionId',record_id) AS body FROM teacher_training_records
      WHERE kind='studentRuntimes' AND body->>'pending'='true' AND (body->>'workAt')::bigint<=$1 ORDER BY (body->>'workAt')::bigint LIMIT 16`,
      [now],
    );
    return result.rows.map((row) => row.body as { ownerId: string; sessionId: string });
  }
  async listTaskWork(now: number) {
    const result = await this.db.query(
      `SELECT jsonb_build_object('ownerId',owner_id,'sessionId',record_id) AS body FROM teacher_training_records
      WHERE kind='classroomTasks' AND body->>'pending'='true' AND (body->>'workAt')::bigint<=$1 ORDER BY (body->>'workAt')::bigint LIMIT 16`,
      [now],
    );
    return result.rows.map((row) => row.body as { ownerId: string; sessionId: string });
  }
  async listAssistantWork(now: number) {
    const result = await this.db.query(
      `SELECT jsonb_build_object('ownerId',owner_id,'sessionId',record_id) AS body FROM teacher_training_records
      WHERE kind='assistantCoaches' AND body->>'pending'='true' AND (body->>'workAt')::bigint<=$1 ORDER BY (body->>'workAt')::bigint LIMIT 16`,
      [now],
    );
    return result.rows.map((row) => row.body as { ownerId: string; sessionId: string });
  }
  async readFaceEvidence(ownerId: string, sessionId: string): Promise<FaceEvidence> {
    const result = await this.db.query(
      'SELECT body FROM teacher_training_face_evidence WHERE owner_id=$1 AND session_id=$2',
      [ownerId, sessionId],
    );
    return (result.rows[0]?.body as FaceEvidence | undefined) ?? emptyFaceEvidence();
  }
  async updateFaceEvidence(
    ownerId: string,
    sessionId: string,
    mutation: (evidence: FaceEvidence) => FaceEvidence,
  ) {
    return this.transaction(async (db) => {
      await db.query(
        'INSERT INTO teacher_training_face_evidence(owner_id,session_id,body) VALUES ($1,$2,$3::jsonb) ON CONFLICT(owner_id,session_id) DO NOTHING',
        [ownerId, sessionId, JSON.stringify(emptyFaceEvidence())],
      );
      const result = await db.query(
        'SELECT body FROM teacher_training_face_evidence WHERE owner_id=$1 AND session_id=$2 FOR UPDATE',
        [ownerId, sessionId],
      );
      const next = mutation(result.rows[0].body as FaceEvidence);
      await db.query(
        'UPDATE teacher_training_face_evidence SET body=$3::jsonb WHERE owner_id=$1 AND session_id=$2',
        [ownerId, sessionId, JSON.stringify(next)],
      );
      return next;
    });
  }
  private async snapshot(
    db: TrainingQueryable,
    ownerId: string,
    sessionId?: string,
    options?: SessionStorageOptions,
  ) {
    if (sessionId) {
      const head = await db.query('SELECT body FROM teacher_training_owners WHERE owner_id=$1', [
        ownerId,
      ]);
      if (isRecordStorage(head.rows[0]?.body)) {
        const includeMaterial = options?.includeMaterial !== false;
        const includeAssets = options?.includeAssets !== false;
        const selected = await db.query(
          `SELECT kind,record_id,body FROM teacher_training_records
          WHERE owner_id=$1 AND (
            (kind IN ('sessions','classrooms','studentRuntimes','classroomTasks','assistantCoaches') AND record_id=$2)
            OR (kind='taskHistory' AND left(record_id,length($2)+1)=$2||':')
            OR (kind='classes' AND record_id=(SELECT body->>'classConfigVersionId' FROM teacher_training_records WHERE owner_id=$1 AND kind='sessions' AND record_id=$2))
            OR (kind='events' AND left(record_id,length($2)+1)=$2||':')
            OR (kind='receipts' AND left(record_id,length($2)+7)='event:'||$2||':')${
              includeMaterial
                ? "\n            OR (kind='materials' AND record_id=(SELECT body->>'materialVersionId' FROM teacher_training_records WHERE owner_id=$1 AND kind='sessions' AND record_id=$2))"
                : ''
            }
          )`,
          [ownerId, sessionId],
        );
        const classroomRow = selected.rows.find(
          (row) => row.kind === 'classrooms' && row.record_id === sessionId,
        );
        const roomId = (
          classroomRow?.body as { voiceRoom?: { id?: unknown } } | undefined
        )?.voiceRoom?.id;
        const voiceReceipts =
          typeof roomId === 'string' && roomId.length > 0
            ? await db.query(
                `SELECT kind,record_id,body FROM teacher_training_records
                WHERE owner_id=$1 AND kind='receipts'
                  AND (left(record_id,length($2))=$2 OR left(record_id,length($3))=$3)`,
                [ownerId, `room-select:${roomId}:`, `room-record:${roomId}:`],
              )
            : { rows: [] };
        const assetIds = new Set<string>();
        for (const row of selected.rows) {
          if (!includeAssets && row.kind === 'materials') continue;
          for (const match of JSON.stringify(row.body).matchAll(
            /"__trainingAsset"\s*:\s*"([a-f0-9]{64})"/g,
          ))
            assetIds.add(match[1]);
        }
        const assets = assetIds.size
          ? await db.query(
              "SELECT kind,record_id,body FROM teacher_training_records WHERE owner_id=$1 AND kind='assets' AND record_id=ANY($2::text[])",
              [ownerId, [...assetIds]],
            )
          : { rows: [] };
        return {
          header: head.rows[0]?.body,
          rows: [...selected.rows, ...voiceReceipts.rows, ...assets.rows],
        };
      }
    }
    const result = await db.query(
      'SELECT o.body AS owner_body, r.kind, r.record_id, r.body FROM teacher_training_owners o LEFT JOIN teacher_training_records r ON r.owner_id=o.owner_id WHERE o.owner_id=$1',
      [ownerId],
    );
    return { header: result.rows[0]?.owner_body, rows: result.rows };
  }
  async read(ownerId: string) {
    const { header, rows } = await this.snapshot(this.db, ownerId);
    return decodeRecords(header, rows);
  }
  async readSession(ownerId: string, sessionId: string, options?: SessionStorageOptions) {
    const { header, rows } = await this.snapshot(this.db, ownerId, sessionId, options);
    return decodeRecords(header, rows, { omitAssets: options?.includeAssets === false });
  }
  async update<T>(ownerId: string, mutation: (state: TrainingState) => T): Promise<T> {
    return this.write(ownerId, mutation);
  }
  async updateSession<T>(
    ownerId: string,
    sessionId: string,
    mutation: (state: TrainingState) => T,
    options?: SessionStorageOptions,
  ): Promise<T> {
    return this.write(ownerId, mutation, sessionId, options);
  }
  private async write<T>(
    ownerId: string,
    mutation: (state: TrainingState) => T,
    sessionId?: string,
    options?: SessionStorageOptions,
  ): Promise<T> {
    return this.transaction(async (db) => {
      await db.query(
        `INSERT INTO teacher_training_owners(owner_id, body) VALUES ($1, $2::jsonb)
        ON CONFLICT(owner_id) DO NOTHING`,
        [ownerId, JSON.stringify(emptyState())],
      );
      await db.query('SELECT body FROM teacher_training_owners WHERE owner_id=$1 FOR UPDATE', [
        ownerId,
      ]);
      const snapshot = await this.snapshot(db, ownerId, sessionId, options);
      const recordStorage = isRecordStorage(snapshot.header);
      const state = decodeRecords(snapshot.header, snapshot.rows, {
        omitAssets: options?.includeAssets === false,
      });
      const encode = () =>
        encodeRecords(sessionId && recordStorage ? { ...state, materials: {} } : state);
      const before = new Map(
        recordStorage ? encode().map((row) => [row.kind + ':' + row.record_id, row.body]) : [],
      );
      const result = mutation(state);
      if (!recordStorage) {
        await db.query('UPDATE teacher_training_owners SET body=$2::jsonb WHERE owner_id=$1', [
          ownerId,
          recordHeader,
        ]);
      }
      for (const row of encode())
        if (before.get(row.kind + ':' + row.record_id) !== row.body)
          await db.query(
            'INSERT INTO teacher_training_records(owner_id,kind,record_id,body) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT(owner_id,kind,record_id) DO UPDATE SET body=excluded.body',
            [ownerId, row.kind, row.record_id, row.body],
          );
      for (const entry of state.studentJournal ?? [])
        await db.query(
          'INSERT INTO teacher_training_student_journal(owner_id,session_id,revision,body) VALUES ($1,$2,$3,$4::jsonb)',
          [ownerId, entry.sessionId, entry.revision, JSON.stringify(entry)],
        );
      return structuredClone(result);
    });
  }
}
