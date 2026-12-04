/** Local assets only; shared by validation, configuration and classroom rendering. */
export const studentAvatarPaths = [
  '/avatars/curious-2.png',
  '/avatars/assist-2.png',
  '/avatars/note-taker-2.png',
  '/avatars/thinker-2.png',
  '/avatars/clown-2.png',
  '/avatars/teacher-2.png',
  '/avatars/curious.png',
  '/avatars/note-taker.png',
  '/avatars/assist.png',
  '/avatars/thinker.png',
  '/avatars/clown.png',
  '/avatars/teacher.png',
  '/avatars/instructor.png',
  '/avatars/user.png',
] as const;

export const studentAvatarOptions = studentAvatarPaths.map((src, index) => ({
  src,
  label: `头像 ${index + 1}`,
}));

export function studentAvatar(student: {
  id: string;
  avatar?: string;
}): (typeof studentAvatarPaths)[number] {
  const selected = studentAvatarPaths.find((src) => src === student.avatar);
  if (selected) return selected;
  // The standard roster has distinct defaults; legacy records need no migration.
  const ordinal = /^student_([1-8])$/.exec(student.id);
  const index = ordinal
    ? Number(ordinal[1]) - 1
    : Array.from(student.id).reduce(
        (hash, character) => (hash * 31 + character.charCodeAt(0)) >>> 0,
        0,
      ) % 8;
  return studentAvatarPaths[index];
}
