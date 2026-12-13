import { useEffect, useState } from "react";
import { useAvatarCatalog } from "../hooks/useAvatarCatalog";
import { sharedAvatar } from "../lib/shareAvatars";
import { Icon } from "./Icon";

export default function SharedAvatar({ avatarId }: { avatarId?: string }) {
  useAvatarCatalog();
  const avatar = sharedAvatar(avatarId);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [avatarId, avatar?.src]);
  const className =
    "h-8 w-8 shrink-0 rounded-full border border-outline-variant/35 bg-primary/10 object-cover";
  return avatar && !failed ? (
    <img
      src={avatar.src}
      alt=""
      width={32}
      height={32}
      draggable={false}
      style={{ objectPosition: avatar.position }}
      onError={() => setFailed(true)}
      className={className}
    />
  ) : (
    <span
      aria-hidden
      className={`${className} flex items-center justify-center text-on-surface-variant`}
    >
      <Icon name="person" className="text-[18px]" />
    </span>
  );
}
