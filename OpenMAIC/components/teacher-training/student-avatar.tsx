'use client';

import Image from 'next/image';
import { useState } from 'react';
import { studentAvatar } from '@/lib/teacher-training/student-avatars';
import styles from './student-avatar.module.css';

export function StudentAvatar({
  student,
  className,
}: {
  student: { id: string; name: string; avatar?: string };
  className?: string;
}) {
  const src = studentAvatar(student);
  const [failedSrc, setFailedSrc] = useState<string>();
  return (
    <span className={`${styles.avatar} ${className ?? ''}`}>
      {failedSrc === src ? (
        <span role="img" aria-label={`${student.name || '学生'}的头像`}>
          {student.name.trim().slice(-1) || '生'}
        </span>
      ) : (
        <Image
          src={src}
          alt={`${student.name || '学生'}的头像`}
          width={80}
          height={80}
          className={styles.image}
          onError={() => setFailedSrc(src)}
        />
      )}
    </span>
  );
}
