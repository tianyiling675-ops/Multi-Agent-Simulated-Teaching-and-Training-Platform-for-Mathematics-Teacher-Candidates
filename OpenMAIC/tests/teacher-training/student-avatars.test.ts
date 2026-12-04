import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { studentAvatar, studentAvatarPaths } from '../../lib/teacher-training/student-avatars';
import {
  initialStudent,
  normalizeClassForm,
  defaultClassForm,
} from '../../lib/teacher-training/class-form';
import { studentSchema } from '../../lib/teacher-training/contracts';

describe('student avatars', () => {
  it('gives all eight default students distinct existing PNG assets', () => {
    const students = Array.from({ length: 8 }, (_, index) => initialStudent('mixed', index));
    expect(new Set(students.map(studentAvatar)).size).toBe(8);
    for (const src of studentAvatarPaths) {
      expect(src.endsWith('.png')).toBe(true);
      expect(existsSync(resolve('public', src.slice(1)))).toBe(true);
    }
  });

  it('keeps legacy defaults stable across renaming and reordering, and persists them on save', () => {
    const form = defaultClassForm(null);
    const legacy = form.students.map(({ avatar: _avatar, ...student }) => student);
    const before = legacy.map(studentAvatar);
    const renamed = legacy.map((student) => ({ ...student, name: '新名字' })).reverse();
    expect(renamed.map(studentAvatar)).toEqual([...before].reverse());
    expect(normalizeClassForm({ ...form, students: legacy }).students.map((s) => s.avatar)).toEqual(
      before,
    );
  });

  it('accepts old records and local choices, rejects arbitrary avatar URLs', () => {
    const { avatar: _avatar, ...legacy } = initialStudent('mixed', 0);
    expect(studentSchema.safeParse(legacy).success).toBe(true);
    expect(studentSchema.safeParse({ ...legacy, avatar: '/avatars/thinker-2.png' }).success).toBe(
      true,
    );
    for (const avatar of [
      'https://example.com/avatar.png',
      'data:image/png;base64,abc',
      '/avatars/missing.png',
    ]) {
      expect(studentSchema.safeParse({ ...legacy, avatar }).success).toBe(false);
    }
  });
});
