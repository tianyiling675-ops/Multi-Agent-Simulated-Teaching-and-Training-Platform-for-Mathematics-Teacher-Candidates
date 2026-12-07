import { describe, expect, it } from 'vitest';
import {
  canConfirmEndSession,
  hasUnpaintedSlideDisplay,
  shouldAllowUnconfirmedVoiceEnd,
} from '../../lib/teacher-training/classroom-guards';

describe('classroom end and display guards', () => {
  it('does not mark slide display as unpainted when the whiteboard is open or there are no pages', () => {
    expect(
      hasUnpaintedSlideDisplay({
        hasPages: true,
        boardOpen: true,
        displayToken: 0,
        paintedToken: -1,
      }),
    ).toBe(false);
    expect(
      hasUnpaintedSlideDisplay({
        hasPages: false,
        boardOpen: false,
        displayToken: 0,
        paintedToken: -1,
      }),
    ).toBe(false);
    expect(
      hasUnpaintedSlideDisplay({
        hasPages: true,
        boardOpen: false,
        displayToken: 1,
        paintedToken: 0,
      }),
    ).toBe(true);
    expect(
      hasUnpaintedSlideDisplay({
        hasPages: true,
        boardOpen: false,
        displayToken: 1,
        paintedToken: 1,
      }),
    ).toBe(false);
  });

  it('allows ending a session after an earlier unconfirmed voice disconnect, while still draining active voice first', () => {
    expect(shouldAllowUnconfirmedVoiceEnd('end', false)).toBe(true);
    expect(shouldAllowUnconfirmedVoiceEnd('end', true)).toBe(false);
    expect(shouldAllowUnconfirmedVoiceEnd('pause', false)).toBe(false);
    expect(shouldAllowUnconfirmedVoiceEnd('resume', false)).toBe(false);
    expect(shouldAllowUnconfirmedVoiceEnd('call_on', false)).toBe(false);
  });

  it('allows confirming end unless saving or unsubmitted speech is present', () => {
    expect(canConfirmEndSession({ saving: false, speech: '' })).toBe(true);
    expect(canConfirmEndSession({ saving: false, speech: '   \n\t ' })).toBe(true);
    expect(canConfirmEndSession({ saving: true, speech: '' })).toBe(false);
    expect(canConfirmEndSession({ saving: false, speech: '未提交的讲解' })).toBe(false);
  });
});
