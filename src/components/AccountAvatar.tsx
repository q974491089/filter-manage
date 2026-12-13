import { useState } from "react";
import { useAvatarCatalog } from "../hooks/useAvatarCatalog";
import { useLocalAvatar } from "../hooks/useLocalAvatar";
import { avatarPosition, avatarSource } from "../lib/avatars";
import type { AuthSession } from "../lib/auth";

export default function AccountAvatar({
  session,
  className = "",
}: {
  session: AuthSession;
  className?: string;
}) {
  useAvatarCatalog();
  const avatar = useLocalAvatar(session);
  const source = avatarSource(session, avatar);
  const [failed, setFailed] = useState<string | null>(null);
  const name =
    session.account.displayName.trim() || session.account.email || "已登录";
  return (
    <span
      data-component="AccountAvatar"
      data-name="local-account-avatar"
      className={`inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary/10 text-primary ${className}`}
    >
      {source && failed !== source ? (
        <img
          src={source}
          alt=""
          draggable={false}
          className="h-full w-full object-cover"
          style={{ objectPosition: avatarPosition(session, avatar) }}
          onError={() => setFailed(source)}
        />
      ) : (
        <span aria-hidden="true" className="font-medium">
          {Array.from(name)[0].toUpperCase()}
        </span>
      )}
    </span>
  );
}
