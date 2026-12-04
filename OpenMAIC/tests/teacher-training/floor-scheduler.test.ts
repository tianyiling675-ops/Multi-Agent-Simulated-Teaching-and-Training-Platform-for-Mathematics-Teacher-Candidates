import { describe, expect, it } from 'vitest';
import { FloorScheduler, type SpeechIntent } from '@/lib/teacher-training/floor-scheduler';

const intent = (studentId = 'lin', revision = 1): SpeechIntent => ({
  id: `intent-${studentId}`,
  studentId,
  revision,
  reason: '除法条件尚未解释',
  evidenceIds: ['teacher-1'],
  expiresAt: 100_000,
});
const evidence = new Set(['teacher-1']);
const create = () => new FloorScheduler(new Set(['lin', 'wang', 'zhou']));

describe('classroom floor policy', () => {
  it('never creates speech from silence alone or accepts hidden evidence', () => {
    const s = create();
    expect(s.decide('proactive', 1, false, 100).grant).toBeUndefined();
    expect(s.propose(intent('unknown'), evidence, 100)).toBe(false);
    expect(s.propose({ ...intent(), evidenceIds: ['private-answer'] }, evidence, 100)).toBe(false);
  });
  it('raises hands during teacher speech and grants only one student afterwards', () => {
    const s = create();
    s.propose(intent(), evidence, 100);
    s.propose(intent('wang'), evidence, 100);
    expect(s.decide('proactive', 1, true, 101).grant).toBeUndefined();
    const first = s.decide('proactive', 1, false, 102).grant!;
    expect(first.studentId).toBe('lin');
    expect(s.decide('proactive', 1, false, 103).grant).toBeUndefined();
    expect(s.mayPlay(first.token, 102, 1)).toBe(true);
  });
  it('withdraws an obsolete doubt when teaching supplies new evidence', () => {
    const s = create();
    s.propose(intent(), evidence, 100);
    expect(s.decide('proactive', 2, false, 101)).toEqual({ hands: [], grant: undefined });
  });
  it('revokes a proactive grant when context changes before audio is played', () => {
    const s = create();
    s.propose(intent(), evidence, 100);
    const grant = s.decide('proactive', 1, false, 101).grant!;
    s.update(2, 102);
    expect(s.mayPlay(grant.token)).toBe(false);
  });
  it('checks proactive expiry and evidence version at the actual playback boundary', () => {
    const s = create();
    s.propose(intent(), evidence, 100);
    const grant = s.decide('proactive', 1, false, 101).grant!;
    expect(s.mayPlay(grant.token, 102, 1)).toBe(true);
    expect(s.mayPlay(grant.token, 102, 2)).toBe(false);
    expect(s.mayPlay(grant.token, 100_000, 1)).toBe(false);
    s.update(1, 100_001);
    expect(s.mayPlay(grant.token, 100_001, 1)).toBe(false);
  });
  it('rejects expired candidates and respects hands-only and paused policies', () => {
    const s = create();
    s.propose(intent(), evidence, 100);
    expect(s.decide('hands_only', 1, false, 101).hands).toEqual(['lin']);
    expect(s.decide('hands_only', 1, false, 102).grant).toBeUndefined();
    expect(s.decide('paused', 1, false, 103).hands).toEqual([]);
    expect(s.decide('proactive', 1, false, 100_001).grant).toBeUndefined();
  });
  it('lets teacher naming preempt a student and prevents late audio from replaying', () => {
    const s = create();
    const first = s.callOn('lin');
    const next = s.callOn('wang');
    expect(s.mayPlay(first.token)).toBe(false);
    s.finish(first.token, 100, true);
    expect(s.mayPlay(next.token)).toBe(true);
    s.yield();
    expect(s.mayPlay(next.token)).toBe(false);
  });
  it('revokes an active grant immediately when participation is paused', () => {
    const s = create();
    const grant = s.callOn('lin');
    s.decide('paused', 1, false, 100);
    expect(s.mayPlay(grant.token)).toBe(false);
  });
  it('applies student and class cooldowns only after actual playback', () => {
    const s = create();
    const first = s.callOn('lin');
    s.finish(first.token, 100, true);
    s.propose(intent(), evidence, 101);
    s.propose(intent('wang'), evidence, 101);
    expect(s.decide('proactive', 1, false, 500).grant).toBeUndefined();
    expect(s.decide('proactive', 1, false, 8_101).grant?.studentId).toBe('wang');
  });
});
