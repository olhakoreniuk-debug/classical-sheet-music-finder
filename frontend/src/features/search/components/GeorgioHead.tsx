// Georgio's head, from the owner's photo of their cat. The animated version
// (pupils glancing left and right) is a GIF; people who prefer reduced motion,
// and places that should stay calm, get the still PNG.
import { useState } from 'react';

export function GeorgioHead({ animated = false, size = 40, className, decorative = false }: { animated?: boolean; size?: number; className?: string | undefined; decorative?: boolean }) {
  const [shown, setShown] = useState(true);
  if (!shown) return null;
  const height = Math.round((size * 101) / 128);
  return (
    <picture className={className}>
      {animated && <source srcSet="/georgio/head.png" media="(prefers-reduced-motion: reduce)" />}
      <img
        src={animated ? '/georgio/head.gif' : '/georgio/head.png'}
        alt={decorative ? '' : '007 Georgio, a grey Scottish Fold cat'}
        width={size}
        height={height}
        onError={() => setShown(false)}
      />
    </picture>
  );
}
