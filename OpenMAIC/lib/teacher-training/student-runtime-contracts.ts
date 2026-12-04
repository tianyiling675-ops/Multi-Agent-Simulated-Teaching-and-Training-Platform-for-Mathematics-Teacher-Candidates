import { z } from 'zod';
import type { StudentConceptState } from './classroom-contracts';

export const taskStates = [
  'unknown',
  'listening',
  'thinking',
  'answering',
  'practicing',
  'waiting',
  'completed',
  'paused',
] as const;
export type StudentRuntimeState = {
  revision: number;
  processedSeq: number;
  transport: 'unknown' | 'connecting' | 'connected' | 'error' | 'disconnected';
  delivery: 'unknown' | 'preparing' | 'playing' | 'holding' | 'idle';
  processing: 'pending' | 'current' | 'failed' | 'stopped';
  task: (typeof taskStates)[number];
  taskSummary: string;
  taskRef?: import('./classroom-task-contracts').StudentTaskReference | null;
  taskRecognition?: 'current' | 'pending' | 'failed' | 'unavailable';
  question: { text: string; evidenceIds: string[] } | null;
  concepts: StudentConceptState[];
  evidenceIds: string[];
  updatedAt: string;
};
export interface StudentObservationJob {
  desiredSeq: number;
  token?: string;
  until?: number;
  retryAt: number;
  attempts: number;
  lastStarted?: number;
}
export interface StudentRuntime {
  version: 1;
  revision: number;
  epoch: number;
  pending: boolean;
  workAt: number;
  students: Record<string, StudentRuntimeState>;
  jobs: Record<string, StudentObservationJob>;
  anchors: Record<string, number>;
  // Playback receipts are scoped to a connection and response, never a student alone.
  playbackReceipts: Record<string, number>;
}
export interface StudentTransition {
  sessionId: string;
  revision: number;
  studentId: string;
  kind:
    | 'baseline'
    | 'transport'
    | 'delivery'
    | 'observation'
    | 'concept'
    | 'lifecycle'
    | 'failure'
    | 'processing';
  source: 'program' | 'model' | 'published_response';
  sourceSeq: number;
  recordedAt: string;
  startedAt?: string;
  model?: string;
  state: StudentRuntimeState;
}
export const observationSchema = z
  .object({
    task: z.enum(taskStates),
    taskSummary: z.string().trim().max(300),
    question: z
      .object({
        text: z.string().trim().min(1).max(300),
        evidenceIds: z.array(z.string().min(1).max(100)).min(1).max(12),
      })
      .strict()
      .nullable(),
    evidenceIds: z.array(z.string().min(1).max(100)).min(1).max(20),
    conceptUpdates: z
      .array(
        z
          .object({
            concept: z.string().trim().min(1).max(200),
            oldRevision: z.number().int().nonnegative(),
            level: z.enum(['confused', 'partial', 'demonstrated']),
            evidenceIds: z.array(z.string().min(1).max(100)).min(1).max(20),
          })
          .strict(),
      )
      .max(8),
  })
  .strict();
export type StudentObservation = z.infer<typeof observationSchema>;

export function initialStudentState(concepts: StudentConceptState[] = []): StudentRuntimeState {
  return {
    revision: 0,
    processedSeq: 0,
    transport: 'unknown',
    delivery: 'unknown',
    processing: 'pending',
    task: 'unknown',
    taskSummary: '',
    question: null,
    concepts: structuredClone(concepts),
    evidenceIds: [],
    updatedAt: new Date().toISOString(),
  };
}
