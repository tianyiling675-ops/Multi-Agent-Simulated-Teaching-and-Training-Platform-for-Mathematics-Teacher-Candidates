import { afterEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  collector: vi.fn(),
  agent: vi.fn(),
  extraction: vi.fn(),
  notify: vi.fn(),
  collectorStop: vi.fn(async () => {}),
  agentStop: vi.fn(async () => {}),
  extractionStop: vi.fn(async () => {}),
  notifyStop: vi.fn(async () => {}),
  poolEnd: vi.fn(async () => {}),
}));
vi.mock('@/lib/server/access-code-warning', () => ({ warnIfAccessCodeIsUnset: vi.fn() }));
vi.mock('@/lib/server/config-validation', () => ({ validateServerConfig: vi.fn() }));
vi.mock('@/lib/persistence/asset-quota', () => ({ resolveAssetQuotaBytes: vi.fn() }));
vi.mock('@/lib/persistence/asset-pending-ttl', () => ({ resolveAssetPendingTtlMs: vi.fn() }));
vi.mock('@/lib/persistence/asset-collector-schedule', () => ({
  startAssetCollectorSchedule: mocks.collector,
}));
vi.mock('@/lib/server/agent-runtime/runner', () => ({ startAgentRunner: mocks.agent }));
vi.mock('@/lib/server/material-extraction/runner', () => ({
  startMaterialExtractionRunner: mocks.extraction,
}));
vi.mock('@/lib/server/agent-runtime/event-notify-bus', () => ({
  startAgentEventNotifyBus: mocks.notify,
}));
vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({ pool: { end: mocks.poolEnd } }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('starts configured durable workers and drains them before closing the pool', async () => {
  vi.stubEnv('NEXT_RUNTIME', 'nodejs');
  vi.stubEnv('DATABASE_URL', 'postgres://test');
  vi.stubEnv('OPENMAIC_AGENT_RUNTIME_ENABLED', 'true');
  mocks.collector.mockReturnValue({ stop: mocks.collectorStop });
  mocks.agent.mockReturnValue({ stop: mocks.agentStop });
  mocks.extraction.mockReturnValue({ stop: mocks.extractionStop });
  mocks.notify.mockReturnValue({ stop: mocks.notifyStop });
  const listeners = new Map<string, () => void>();
  vi.spyOn(process, 'once').mockImplementation(((event: string, listener: () => void) => {
    listeners.set(event, listener);
    return process;
  }) as typeof process.once);
  const { register } = await import('@/instrumentation');
  await register();
  expect(mocks.collector).toHaveBeenCalledOnce();
  expect(mocks.agent).toHaveBeenCalledOnce();
  expect(mocks.extraction).toHaveBeenCalledOnce();
  expect(mocks.notify).toHaveBeenCalledOnce();
  listeners.get('SIGTERM')!();
  listeners.get('SIGINT')!();
  await vi.waitFor(() => expect(mocks.poolEnd).toHaveBeenCalledOnce());
  expect(mocks.extractionStop).toHaveBeenCalledOnce();
  expect(mocks.agentStop).toHaveBeenCalledOnce();
  expect(mocks.notifyStop).toHaveBeenCalledOnce();
  expect(mocks.collectorStop).toHaveBeenCalledOnce();
  expect(mocks.agentStop.mock.invocationCallOrder[0]).toBeLessThan(
    mocks.poolEnd.mock.invocationCallOrder[0],
  );
});
