// 007 Georgio's avatar: the image supplied by the project owner, served from
// frontend/public/georgio-avatar.png. If the file is missing, nothing is shown
// (no generated substitute).
import { useState } from 'react';
import styles from './DiscoverPage.module.css';

export const GEORGIO_AVATAR_URL = '/georgio-avatar.png';

export function GeorgioAvatar({ size = 56 }: { size?: number }) {
  const [available, setAvailable] = useState(true);
  if (!available) return null;
  return (
    <img
      className={styles.avatar}
      src={GEORGIO_AVATAR_URL}
      alt="007 Georgio, the research cat"
      width={size}
      height={size}
      onError={() => setAvailable(false)}
    />
  );
}
