import { expect, it } from 'vitest';

// Explicit opt-in: the normal suite never calls a paid model endpoint.
it.skipIf(process.env.TEACHER_INTERACTION_LIVE !== '1')(
  'verifies the configured real classroom control model',
  async () => {
    const { runTeacherInteractionProbe } = await import('../../scripts/probe-teacher-interaction');
    const report = await runTeacherInteractionProbe();
    expect(report.error).toBeUndefined();
    expect(report.cases).toHaveLength(2);
    expect(report.cases.every((result) => result.passed)).toBe(true);
    expect(report.intentFormation).toBe(true);
    expect(report.autonomousFloorGranted).toBe(true);
    expect(report.intentResolution).toBe(true);
  },
  60000,
);
