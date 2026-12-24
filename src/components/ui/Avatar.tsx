'use client';

import { useState } from 'react';
import Image from 'next/image';
import { avatarPath, derivedAvatar, type AvatarKey } from '@/lib/avatars';
import { cn } from '@/lib/utils';

interface CircleProps {
  src: string;
  /** Another size than the 44 × 44 of a row. */
  className?: string;
  onError?: () => void;
}

function Circle({ src, className, onError }: CircleProps) {
  return (
    // The colour is the background of the characters, so a picture has no visible square.
    <span
      className={cn(
        'relative block size-[44px] shrink-0 overflow-hidden rounded-full bg-[#fefaf4]',
        className
      )}
    >
      <Image
        key={src}
        src={src}
        alt=""
        width={320}
        height={320}
        // The browser asks for the picture itself: the optimizer would need a permission for the
        // hosts of others. They do not learn which page showed it.
        unoptimized
        referrerPolicy="no-referrer"
        loading="eager"
        onError={onError}
        // Absolute: Safari has no height for a percentage inside a box that is sized by its ratio.
        className="absolute inset-0 size-full object-cover"
      />
    </span>
  );
}

interface AvatarProps {
  userId: string;
  /** The stored `User.image`: a character, a picture of Google, or nothing. */
  image: string | null | undefined;
  className?: string;
}

/**
 * The picture of a person: a circle that keeps its shape next to a name of any length. Without a
 * picture, or when the stored one does not load, it shows the character of the account. The name
 * stands next to it, so a screen reader does not hear the picture.
 */
export function Avatar({ userId, image, className }: AvatarProps) {
  // The address that failed and not a flag, so another picture is tried again.
  const [failed, setFailed] = useState<string | null>(null);
  if (image?.trim() && image !== failed)
    return <Circle src={image} className={className} onError={() => setFailed(image)} />;
  return <Circle src={avatarPath(derivedAvatar(userId))} className={className} />;
}

/** One of the characters, whoever looks at it. It is never replaced by another one. */
export function CharacterPicture({
  character,
  className,
}: {
  character: AvatarKey;
  className?: string;
}) {
  return <Circle src={avatarPath(character)} className={className} />;
}
