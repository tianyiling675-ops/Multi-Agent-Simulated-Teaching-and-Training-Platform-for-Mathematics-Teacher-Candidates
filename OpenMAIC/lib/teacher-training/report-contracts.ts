import { z } from 'zod';
import type { ReviewFacts } from './review-analytics';

export const dimensionNames = {
  content: '教学内容',
  method: '教学方法',
  performance: '课堂表现',
  effect: '教学效果',
} as const;
export const reportStatusNames = {
  review: '待复核',
  attention: '建议关注',
  insufficient: '证据不足',
} as const;
const text = z.string().trim().min(1).max(600);
const ids = z.array(z.string().min(1).max(100)).max(12);
export const reportAnalysisSchema = z
  .object({
    summary: text,
    dimensions: z
      .array(
        z
          .object({
            id: z.enum(['content', 'method', 'performance', 'effect']),
            status: z.enum(['review', 'attention', 'insufficient']),
            note: text,
            eventIds: ids,
          })
          .strict(),
      )
      .length(4)
      .refine((entries) => new Set(entries.map((entry) => entry.id)).size === 4),
    findings: z
      .array(
        z
          .object({
            kind: z.enum(['strength', 'improvement']),
            title: z.string().trim().min(1).max(80),
            note: text,
            eventIds: ids.min(1),
            practice: z.string().trim().max(600).optional(),
          })
          .strict(),
      )
      .max(6),
    classifications: z
      .array(
        z
          .object({
            eventId: z.string().min(1).max(100),
            intent: z.enum(['explain', 'question', 'check']),
          })
          .strict(),
      )
      .max(500),
    questionLevels: z
      .array(
        z
          .object({
            eventId: z.string().min(1).max(100),
            level: z.enum(['remember', 'understand', 'analyze', 'transfer']),
          })
          .strict(),
      )
      .max(200)
      .optional(),
  })
  .strict();
export type ReportAnalysis = z.infer<typeof reportAnalysisSchema>;
export interface ReviewReport {
  taskFacts?: ReturnType<typeof import('./classroom-task-review').taskReportContext>;
  classroomTaskRevision?: number;
  studentRuntimeRevision?: number;
  id: string;
  sessionId: string;
  sourceHash: string;
  sourceSeq: number;
  materialVersionId: string;
  materialHash: string;
  version: 1;
  rubricVersion: string;
  generatedAt: string;
  model: string;
  analysis: ReportAnalysis;
  facts: ReviewFacts;
  coverage: {
    total: number;
    analyzed: number;
    excerpted: number;
    partial: boolean;
    materialExcerpted: boolean;
    taskTotal?: number;
    taskAnalyzed?: number;
    taskPartial?: boolean;
  };
}
export interface ReviewReportRecord {
  latest?: ReviewReport;
  job?: { token: string; requestId: string; sourceHash: string; startedAt: number };
  lastRequestId?: string;
  error?: string;
}
export interface ReviewReportView {
  report: ReviewReport | null;
  generating: boolean;
  error?: string;
  stale: boolean;
}
