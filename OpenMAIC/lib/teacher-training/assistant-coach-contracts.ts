import { z } from 'zod';

export const assistantHintCategorySchema = z.enum(['math_error', 'guidance_gap']);
export type AssistantHintCategory = z.infer<typeof assistantHintCategorySchema>;

export const assistantHintConfidenceSchema = z.enum(['low', 'medium', 'high']);
export type AssistantHintConfidence = z.infer<typeof assistantHintConfidenceSchema>;

export interface AssistantHint {
  id: string;
  sessionId: string;
  eventId: string;
  seq: number;
  category: AssistantHintCategory;
  confidence: 'high';
  title: string;
  quote: string;
  detail: string;
  suggestion: string;
  createdAt: string;
  dismissedAt?: string;
}

export interface AssistantCoachRuntime {
  version: 1;
  revision: number;
  processedSeq: number;
  desiredSeq: number;
  epoch: number;
  pending: boolean;
  workAt: number;
  attempts: number;
  token?: string;
  until?: number;
  lastError?: string;
  lastCheckedAt?: string;
  lastHintAtByCategory: Partial<Record<AssistantHintCategory, number>>;
  hints: AssistantHint[];
}

export interface AssistantHintsView {
  revision: number;
  processedSeq: number;
  desiredSeq: number;
  pending: boolean;
  analyzing: boolean;
  failed: boolean;
  lastError?: string;
  hints: AssistantHint[];
}

export const assistantCheckCandidateSchema = z
  .object({
    category: assistantHintCategorySchema,
    confidence: assistantHintConfidenceSchema,
    eventId: z.string().min(1).max(100),
    title: z.string().trim().min(2).max(32),
    quote: z.string().trim().min(2).max(160),
    detail: z.string().trim().min(4).max(200),
    suggestion: z.string().trim().min(2).max(140),
  })
  .strict();

export const assistantCheckOutputSchema = z
  .object({
    hints: z.array(assistantCheckCandidateSchema).max(2),
  })
  .strict();

export type AssistantCheckOutput = z.infer<typeof assistantCheckOutputSchema>;

export const dismissHintSchema = z
  .object({
    hintId: z.string().min(1).max(100),
  })
  .strict();

export const assistantCategoryLabels: Record<AssistantHintCategory, string> = {
  math_error: '疑似口误核对',
  guidance_gap: '思路引导建议',
};
