import { z } from 'zod';

export const taskKinds = ['unknown', 'explanation', 'question', 'exercise', 'check'] as const;
export const expectedActions = [
  'unknown',
  'listen',
  'think',
  'answer',
  'practice',
  'none',
] as const;
export type ExpectedAction = (typeof expectedActions)[number];
const eventId = z.string().min(1).max(100);
export const taskEvidenceSchema = z
  .object({ eventId, quote: z.string().trim().min(1).max(1000) })
  .strict();
export const taskAssignmentsSchema = z.record(eventId, z.enum(expectedActions));
export interface ClassroomTask {
  id: string;
  version: number;
  number: number;
  kind: (typeof taskKinds)[number];
  instruction: string;
  assignments: Record<string, ExpectedAction>;
  status: 'inferred' | 'pending' | 'corrected';
  phase: 'active' | 'paused' | 'closed';
  startSeq: number;
  endSeq: number | null;
  evidence: z.infer<typeof taskEvidenceSchema>[];
  planSegmentId?: string;
  restoredFrom?: { sessionId: string; taskId: string };
}
export interface TaskResponseAssessment {
  key: string;
  taskId: string;
  taskVersion: number;
  studentId: string;
  eventIds: string[];
  verdict: 'responds' | 'partial' | 'off_topic' | 'unknown';
  evidenceIds: string[];
}
export type ClassroomTaskEntry = {
  sessionId: string;
  revision: number;
  effectiveSeq: number;
  recordedAt: string;
  source: 'model' | 'program' | 'teacher';
} & (
  | { kind: 'task'; task: ClassroomTask }
  | { kind: 'response'; response: TaskResponseAssessment }
);
export interface ClassroomTaskRuntime {
  version: 1;
  revision: number;
  processedSeq: number;
  observedFromSeq?: number;
  desiredSeq: number;
  epoch: number;
  pending: boolean;
  workAt: number;
  attempts: number;
  token?: string;
  until?: number;
  activeId?: string;
  tasks: Record<string, ClassroomTask>;
  responses: Record<string, TaskResponseAssessment>;
  anchors: Record<string, number>;
}
export interface StudentTaskReference {
  id: string;
  version: number;
  number: number;
  instruction: string;
  expectedAction: ExpectedAction;
}
const modelEvidenceSchema = z.object({
  eventId,
  quote: z.string().trim().min(1).max(1000),
});
export const taskAnalysisSchema = z.object({
  changes: z
    .array(
      z.object({
        action: z.enum(['start', 'update', 'close', 'uncertain']),
        eventId,
        kind: z.enum(taskKinds),
        instruction: z.string().trim().min(1).max(600),
        assignments: z.record(z.string(), z.enum(expectedActions)).default({}),
        evidence: z.array(modelEvidenceSchema).min(1).max(12),
        planSegmentId: z.string().trim().max(100).nullable().optional(),
      }),
    )
    .max(24)
    .default([]),
  responses: z
    .array(
      z.object({
        eventIds: z.array(eventId).min(1).max(24),
        verdict: z.enum(['responds', 'partial', 'off_topic', 'unknown']),
        evidenceIds: z.array(eventId).max(24).default([]),
      }),
    )
    .max(24)
    .default([]),
});
export type TaskAnalysis = z.infer<typeof taskAnalysisSchema>;
export const taskCorrectionSchema = z
  .object({
    clientRequestId: eventId,
    expectedRevision: z.number().int().nonnegative(),
    taskId: eventId.optional(),
    kind: z.enum(taskKinds),
    instruction: z.string().trim().min(1).max(600),
    assignments: taskAssignmentsSchema,
    startEventId: eventId,
    endEventId: eventId.nullable(),
    evidence: z.array(taskEvidenceSchema).min(1).max(12),
  })
  .strict();
