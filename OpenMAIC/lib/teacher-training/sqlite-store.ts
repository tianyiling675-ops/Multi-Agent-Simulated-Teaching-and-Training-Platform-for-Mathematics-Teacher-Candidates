import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SessionStorageOptions, TrainingStore } from './store';
import {
  encodeRecords,
  decodeRecords,
  isRecordStorage,
  recordHeader,
  type StoredRecord,
} from './record-storage';
import type { TrainingState } from './contracts';
import { emptyFaceEvidence, type FaceEvidence } from './face-evidence';

// Node >=22.19 is already the app's engine contract. Keep native SQLite
// server-only and avoid adding a native npm dependency or browser import.
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: string[]): { body: string } | undefined;
    all(...params: string[]): (StoredRecord & { owner_body: string })[];
    run(...params: string[]): unknown;
  };
  close(): void;
}

export class SqliteTrainingStore implements TrainingStore {
  private db: SqliteDatabase;
  constructor(filename: string) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
    // Load the native builtin at runtime: Turbopack rewrites createRequire's
    // node:sqlite call into a failing CommonJS external on Windows.
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as {
      DatabaseSync: new (filename: string) => SqliteDatabase;
    };
    this.db = new DatabaseSync(filename);
    this.db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS teacher_training_owners (owner_id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS teacher_training_records (owner_id TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(owner_id,kind,record_id));
      CREATE TABLE IF NOT EXISTS teacher_training_face_evidence (owner_id TEXT NOT NULL, session_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(owner_id,session_id));
      CREATE INDEX IF NOT EXISTS teacher_training_student_work ON teacher_training_records(json_extract(body,'$.workAt')) WHERE kind='studentRuntimes' AND json_extract(body,'$.pending')=1;
      CREATE INDEX IF NOT EXISTS teacher_training_task_work ON teacher_training_records(json_extract(body,'$.workAt')) WHERE kind='classroomTasks' AND json_extract(body,'$.pending')=1;
      CREATE INDEX IF NOT EXISTS teacher_training_assistant_work ON teacher_training_records(json_extract(body,'$.workAt')) WHERE kind='assistantCoaches' AND json_extract(body,'$.pending')=1;
      CREATE TABLE IF NOT EXISTS teacher_training_student_journal (owner_id TEXT NOT NULL, session_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(owner_id,session_id,revision));`);
  }
  async readStudentHistory(
    ownerId: string,
    sessionId: string,
    after = 0,
    limit = 200,
    through = Number.MAX_SAFE_INTEGER,
  ) {
    return this.db
      .prepare(
        'SELECT body FROM teacher_training_student_journal WHERE owner_id=? AND session_id=? AND revision>CAST(? AS INTEGER) AND revision<=CAST(? AS INTEGER) ORDER BY revision LIMIT CAST(? AS INTEGER)',
      )
      .all(
        ownerId,
        sessionId,
        String(after),
        String(through),
        String(Math.min(500, Math.max(1, limit))),
      )
      .map(
        (row) => JSON.parse(row.body) as import('./student-runtime-contracts').StudentTransition,
      );
  }
  async listStudentWork(now: number) {
    return this.db
      .prepare(
        `SELECT body,owner_id AS owner_body,record_id FROM teacher_training_records WHERE kind='studentRuntimes'
      AND json_extract(body,'$.pending')=1 AND json_extract(body,'$.workAt')<=CAST(? AS INTEGER) ORDER BY json_extract(body,'$.workAt') LIMIT 16`,
      )
      .all(String(now))
      .map((row) => ({ ownerId: row.owner_body, sessionId: row.record_id }));
  }
  async listTaskWork(now: number) {
    return this.db
      .prepare(
        `SELECT body,owner_id AS owner_body,record_id FROM teacher_training_records WHERE kind='classroomTasks'
      AND json_extract(body,'$.pending')=1 AND json_extract(body,'$.workAt')<=CAST(? AS INTEGER) ORDER BY json_extract(body,'$.workAt') LIMIT 16`,
      )
      .all(String(now))
      .map((row) => ({ ownerId: row.owner_body, sessionId: row.record_id }));
  }
  async listAssistantWork(now: number) {
    return this.db
      .prepare(
        `SELECT body,owner_id AS owner_body,record_id FROM teacher_training_records WHERE kind='assistantCoaches'
      AND json_extract(body,'$.pending')=1 AND json_extract(body,'$.workAt')<=CAST(? AS INTEGER) ORDER BY json_extract(body,'$.workAt') LIMIT 16`,
      )
      .all(String(now))
      .map((row) => ({ ownerId: row.owner_body, sessionId: row.record_id }));
  }
  private faceEvidence(ownerId: string, sessionId: string): FaceEvidence {
    const row = this.db
      .prepare('SELECT body FROM teacher_training_face_evidence WHERE owner_id=? AND session_id=?')
      .get(ownerId, sessionId);
    return row ? JSON.parse(row.body) : emptyFaceEvidence();
  }
  async readFaceEvidence(ownerId: string, sessionId: string) {
    return this.faceEvidence(ownerId, sessionId);
  }
  async updateFaceEvidence(
    ownerId: string,
    sessionId: string,
    mutation: (evidence: FaceEvidence) => FaceEvidence,
  ) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const next = mutation(this.faceEvidence(ownerId, sessionId));
      this.db
        .prepare(
          'INSERT INTO teacher_training_face_evidence(owner_id,session_id,body) VALUES (?,?,?) ON CONFLICT(owner_id,session_id) DO UPDATE SET body=excluded.body',
        )
        .run(ownerId, sessionId, JSON.stringify(next));
      this.db.exec('COMMIT');
      return next;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  private snapshot(ownerId: string, sessionId?: string, options?: SessionStorageOptions) {
    if (sessionId) {
      const head = this.db
        .prepare('SELECT body FROM teacher_training_owners WHERE owner_id=?')
        .get(ownerId);
      if (isRecordStorage(head?.body)) {
        const includeMaterial = options?.includeMaterial !== false;
        const includeAssets = options?.includeAssets !== false;
        const selected = this.db
          .prepare(
            `SELECT kind,record_id,body FROM teacher_training_records
            WHERE owner_id=? AND (
              (kind IN ('sessions','classrooms','studentRuntimes','classroomTasks','assistantCoaches') AND record_id=?)
              OR (kind='taskHistory' AND substr(record_id,1,length(?)+1)=?||':')
              OR (kind='classes' AND record_id=(SELECT json_extract(body,'$.classConfigVersionId') FROM teacher_training_records WHERE owner_id=? AND kind='sessions' AND record_id=?))
              OR (kind='events' AND substr(record_id,1,length(?)+1)=?||':')
              OR (kind='receipts' AND substr(record_id,1,length(?)+7)='event:'||?||':')${
                includeMaterial
                  ? "\n              OR (kind='materials' AND record_id=(SELECT json_extract(body,'$.materialVersionId') FROM teacher_training_records WHERE owner_id=? AND kind='sessions' AND record_id=?))"
                  : ''
              }
            )`,
          )
          .all(
            ...(includeMaterial
              ? [
                  ownerId,
                  sessionId,
                  sessionId,
                  sessionId,
                  ownerId,
                  sessionId,
                  sessionId,
                  sessionId,
                  sessionId,
                  sessionId,
                  ownerId,
                  sessionId,
                ]
              : [
                  ownerId,
                  sessionId,
                  sessionId,
                  sessionId,
                  ownerId,
                  sessionId,
                  sessionId,
                  sessionId,
                  sessionId,
                  sessionId,
                ]),
          );
        const classroomRow = selected.find(
          (row) => row.kind === 'classrooms' && row.record_id === sessionId,
        );
        const roomId = classroomRow
          ? ((JSON.parse(classroomRow.body) as { voiceRoom?: { id?: unknown } }).voiceRoom?.id)
          : undefined;
        const voiceReceipts =
          typeof roomId === 'string' && roomId.length > 0
            ? this.db
                .prepare(
                  `SELECT kind,record_id,body FROM teacher_training_records
                  WHERE owner_id=? AND kind='receipts'
                    AND (substr(record_id,1,length(?))=? OR substr(record_id,1,length(?))=?)`,
                )
                .all(
                  ownerId,
                  `room-select:${roomId}:`,
                  `room-select:${roomId}:`,
                  `room-record:${roomId}:`,
                  `room-record:${roomId}:`,
                )
            : [];
        const assetIds = new Set<string>();
        for (const row of selected) {
          if (!includeAssets && row.kind === 'materials') continue;
          for (const match of row.body.matchAll(/"__trainingAsset"\s*:\s*"([a-f0-9]{64})"/g))
            assetIds.add(match[1]);
        }
        const assets = assetIds.size
          ? [...assetIds].flatMap((id) => {
              const row = this.db
                .prepare(
                  "SELECT kind,record_id,body FROM teacher_training_records WHERE owner_id=? AND kind='assets' AND record_id=?",
                )
                .all(ownerId, id);
              return row;
            })
          : [];
        return { header: head?.body, rows: [...selected, ...voiceReceipts, ...assets] };
      }
    }
    const rows = this.db
      .prepare(
        'SELECT o.body AS owner_body, r.kind, r.record_id, r.body FROM teacher_training_owners o LEFT JOIN teacher_training_records r ON r.owner_id=o.owner_id WHERE o.owner_id=?',
      )
      .all(ownerId);
    return { header: rows[0]?.owner_body, rows };
  }
  async read(ownerId: string): Promise<TrainingState> {
    const { header, rows } = this.snapshot(ownerId);
    return decodeRecords(header, rows);
  }
  async readSession(
    ownerId: string,
    sessionId: string,
    options?: SessionStorageOptions,
  ): Promise<TrainingState> {
    const { header, rows } = this.snapshot(ownerId, sessionId, options);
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
  private write<T>(
    ownerId: string,
    mutation: (state: TrainingState) => T,
    sessionId?: string,
    options?: SessionStorageOptions,
  ): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const snapshot = this.snapshot(ownerId, sessionId, options);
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
        this.db
          .prepare(
            'INSERT INTO teacher_training_owners(owner_id,body) VALUES (?,?) ON CONFLICT(owner_id) DO UPDATE SET body=excluded.body',
          )
          .run(ownerId, recordHeader);
      }
      const upsert = this.db.prepare(
        'INSERT INTO teacher_training_records(owner_id,kind,record_id,body) VALUES (?,?,?,?) ON CONFLICT(owner_id,kind,record_id) DO UPDATE SET body=excluded.body',
      );
      for (const row of encode())
        if (before.get(row.kind + ':' + row.record_id) !== row.body)
          upsert.run(ownerId, row.kind, row.record_id, row.body);
      for (const entry of state.studentJournal ?? [])
        this.db
          .prepare(
            'INSERT INTO teacher_training_student_journal(owner_id,session_id,revision,body) VALUES (?,?,CAST(? AS INTEGER),?)',
          )
          .run(ownerId, entry.sessionId, String(entry.revision), JSON.stringify(entry));
      this.db.exec('COMMIT');
      return structuredClone(result);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  close() {
    this.db.close();
  }
}
