export type ParticipationPolicy = 'hands_only' | 'proactive' | 'paused';

export interface SpeechIntent {
  id: string;
  studentId: string;
  evidenceIds: string[];
  revision: number;
  expiresAt: number;
  reason: string;
}

/** Application policy, independent of provider-specific turn detection.
 * A timer can expire an intent, but can never invent one or grant the floor. */
export class FloorScheduler {
  private intents = new Map<string, SpeechIntent>();
  private lastSpoken = new Map<string, number>();
  private lastClassSpeech = -Infinity;
  private active?: { studentId: string; token: number; revision?: number; expiresAt?: number };
  private epoch = 0;

  constructor(
    private readonly students: ReadonlySet<string>,
    private readonly cooldownMs = 30_000,
    private readonly classCooldownMs = 8_000,
  ) {}

  propose(intent: SpeechIntent, visibleEvidence: ReadonlySet<string>, now: number) {
    if (
      !this.students.has(intent.studentId) ||
      !intent.reason.trim() ||
      !intent.evidenceIds.length ||
      intent.expiresAt <= now ||
      !intent.evidenceIds.every((id) => visibleEvidence.has(id))
    )
      return false;
    // One current candidate per student. New understanding replaces old doubts.
    this.intents.set(intent.studentId, structuredClone(intent));
    return true;
  }

  update(revision: number, now: number) {
    if (
      this.active &&
      ((this.active.revision !== undefined && this.active.revision !== revision) ||
        (this.active.expiresAt !== undefined && this.active.expiresAt <= now))
    )
      this.yield();
    for (const [student, intent] of this.intents) {
      if (intent.revision !== revision || intent.expiresAt <= now) this.intents.delete(student);
    }
  }

  decide(policy: ParticipationPolicy, revision: number, teacherSpeaking: boolean, now: number) {
    this.update(revision, now);
    if (policy === 'paused') {
      this.yield();
      return { hands: [], grant: undefined };
    }
    const candidates = [...this.intents.values()];
    const hands = candidates.map((intent) => intent.studentId);
    if (
      policy !== 'proactive' ||
      teacherSpeaking ||
      this.active ||
      now - this.lastClassSpeech < this.classCooldownMs
    )
      return { hands, grant: undefined };
    const intent = candidates.find(
      (candidate) =>
        now - (this.lastSpoken.get(candidate.studentId) ?? -Infinity) >= this.cooldownMs,
    );
    if (!intent) return { hands, grant: undefined };
    const authorization = this.callOn(intent.studentId);
    this.active!.revision = revision;
    this.active!.expiresAt = intent.expiresAt;
    return {
      hands: hands.filter((id) => id !== intent.studentId),
      grant: { ...intent, ...authorization },
    };
  }

  callOn(studentId: string) {
    if (!this.students.has(studentId)) throw new Error('Unknown classroom student');
    this.intents.delete(studentId);
    this.active = { studentId, token: ++this.epoch };
    return { ...this.active };
  }

  mayPlay(token: number, now = Date.now(), revision = this.active?.revision) {
    return (
      this.active?.token === token &&
      (this.active.expiresAt === undefined || this.active.expiresAt > now) &&
      this.active.revision === revision
    );
  }

  finish(token: number, now: number, played: boolean) {
    if (!this.active || this.active.token !== token) return;
    if (played) {
      this.lastSpoken.set(this.active.studentId, now);
      this.lastClassSpeech = now;
    }
    this.active = undefined;
  }

  yield() {
    this.active = undefined;
    this.epoch++;
  }
}
