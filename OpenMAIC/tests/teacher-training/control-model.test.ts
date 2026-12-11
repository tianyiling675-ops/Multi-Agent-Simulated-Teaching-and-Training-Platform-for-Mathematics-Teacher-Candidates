import { afterEach, expect, it, vi } from 'vitest';
import { callLLM } from '@/lib/ai/llm';
import { resolveModel } from '@/lib/server/resolve-model';
import { trainingModel } from '@/lib/teacher-training/model';

vi.mock('@/lib/ai/llm', () => ({ callLLM: vi.fn() }));
vi.mock('@/lib/server/resolve-model', () => ({ resolveModel: vi.fn() }));
afterEach(() => vi.resetAllMocks());

it.each([
  { stage: 'teacher-interaction' as const, configured: undefined, expected: { mode: 'disabled' } },
  {
    stage: 'teacher-interaction' as const,
    configured: { mode: 'enabled' as const },
    expected: { mode: 'enabled' },
  },
  { stage: 'classroom-task' as const, configured: undefined, expected: { mode: 'disabled' } },
  { stage: 'student-observation' as const, configured: undefined, expected: { mode: 'disabled' } },
  { stage: 'chat-adapter' as const, configured: undefined, expected: { mode: 'disabled' } },
  {
    stage: 'chat-adapter' as const,
    configured: { mode: 'enabled' as const },
    expected: { mode: 'enabled' },
  },
  { stage: 'scene-outlines-stream' as const, configured: undefined, expected: undefined },
])(
  'uses bounded classroom-control defaults while honoring the operator ($stage, $configured)',
  async ({ stage, configured, expected }) => {
    vi.mocked(resolveModel).mockResolvedValue({
      model: {},
      modelInfo: { capabilities: {} },
      thinkingConfig: configured,
    } as unknown as Awaited<ReturnType<typeof resolveModel>>);
    vi.mocked(callLLM).mockResolvedValue({ text: '{"ready":true}' } as Awaited<
      ReturnType<typeof callLLM>
    >);
    const generate = await trainingModel(new Request('http://localhost'), stage, {
      timeoutMs: 10000,
      maxOutputTokens: 512,
    });
    await generate('判断是否有疑问', '合成课堂');
    expect(vi.mocked(callLLM).mock.calls[0][3]).toEqual(expected);
    expect(vi.mocked(callLLM).mock.calls[0][0].maxOutputTokens).toBe(512);
  },
);
