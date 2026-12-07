export interface SlideDisplayGuardInput {
  hasPages: boolean;
  boardOpen: boolean;
  displayToken: number;
  paintedToken: number;
}

export function hasUnpaintedSlideDisplay({
  hasPages,
  boardOpen,
  displayToken,
  paintedToken,
}: SlideDisplayGuardInput): boolean {
  return hasPages && !boardOpen && paintedToken !== displayToken;
}

export function shouldAllowUnconfirmedVoiceEnd(
  command: string,
  hasActiveVoiceConnection: boolean,
): boolean {
  return command === 'end' && !hasActiveVoiceConnection;
}

export function canConfirmEndSession(input: { saving: boolean; speech: string }): boolean {
  return !input.saving && !input.speech.trim();
}
