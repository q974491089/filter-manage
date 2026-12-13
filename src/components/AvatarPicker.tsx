import { useEffect, useRef, useState } from "react";
import { useAvatarCatalog } from "../hooks/useAvatarCatalog";
import { useLocalAvatar } from "../hooks/useLocalAvatar";
import {
  avatarPosition,
  avatarSource,
  builtinAvatar,
  prepareCustomAvatar,
  saveLocalAvatar,
  type LocalAvatar,
} from "../lib/avatars";
import type { AuthSession } from "../lib/auth";
import { Icon } from "./Icon";

interface AvatarPickerProps {
  session: AuthSession;
  onClose: () => void;
  onSaved: () => void;
}

const buttonClass =
  "h-9 px-md rounded-md text-body-sm font-medium disabled:opacity-50 disabled:pointer-events-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary transition-colors";

export default function AvatarPicker({
  session,
  onClose,
  onSaved,
}: AvatarPickerProps) {
  const catalog = useAvatarCatalog({ refreshOnMount: true });
  const current = useLocalAvatar(session);
  const [draft, setDraft] = useState<LocalAvatar | null>(current);
  const [category, setCategory] = useState(
    current?.kind === "custom"
      ? (catalog.categories[0]?.id ?? "anime")
      : builtinAvatar(session, current).category,
  );
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(
    () => () => {
      request.current++;
    },
    [],
  );

  useEffect(() => {
    if (
      catalog.categories.length > 0 &&
      !catalog.categories.some((item) => item.id === category)
    ) {
      setCategory(catalog.categories[0].id);
    }
  }, [catalog.categories, category]);

  const select = (value: LocalAvatar | null) => {
    request.current++;
    setProcessing(false);
    setDraft(value);
    setError("");
  };
  const importImage = async (file: File) => {
    const intent = ++request.current;
    setProcessing(true);
    setError("");
    try {
      const value = await prepareCustomAvatar(file);
      if (intent === request.current) setDraft(value);
    } catch (failure) {
      if (intent === request.current) {
        setError(
          failure instanceof Error ? failure.message : "图片处理失败，请重试",
        );
      }
    } finally {
      if (intent === request.current) setProcessing(false);
    }
  };
  const save = () => {
    if (processing) return;
    try {
      saveLocalAvatar(session, draft);
      onSaved();
      onClose();
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "头像保存失败，请重试",
      );
    }
  };
  const selectedAvatar =
    draft?.kind === "custom" ? null : builtinAvatar(session, draft);
  const activeCategoryName =
    catalog.categories.find((item) => item.id === category)?.name ?? "";

  return (
    <section
      data-component="AvatarPicker"
      data-name="local-avatar-picker"
      aria-labelledby="avatar-picker-title"
      className="rounded-lg border border-outline-variant/25 bg-surface-container-high/60 p-md flex flex-col gap-md"
    >
      <div className="flex items-center gap-md">
        <img
          src={avatarSource(session, draft)}
          alt="新头像预览"
          draggable={false}
          style={{ objectPosition: avatarPosition(session, draft) }}
          className="h-16 w-16 shrink-0 rounded-full bg-primary/10 object-cover"
        />
        <div className="min-w-0 flex-1">
          <h3
            id="avatar-picker-title"
            className="text-body-md font-medium text-on-surface"
          >
            选择头像
          </h3>
          <p className="mt-xs text-body-sm text-on-surface-variant">
            仅在这台设备生效，不会上传或云端同步。
          </p>
        </div>
      </div>
      <div
        role="group"
        aria-label="头像分类"
        className="flex gap-xs overflow-x-auto rounded-lg bg-surface-container p-xs"
      >
        {catalog.categories.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={category === item.id}
            onClick={() => setCategory(item.id)}
            className={`min-h-9 flex-1 whitespace-nowrap rounded-md px-sm text-body-sm font-medium transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${
              category === item.id
                ? "bg-primary/15 text-primary"
                : "text-on-surface-variant hover:bg-surface-variant/50"
            }`}
          >
            {item.name}
          </button>
        ))}
      </div>
      <div
        role="group"
        aria-label={`${activeCategoryName}头像`}
        className="grid grid-cols-4 gap-sm"
      >
        {catalog.items
          .filter((avatar) => avatar.category === category)
          .map((avatar) => {
            const selected = selectedAvatar?.id === avatar.id;
            return (
              <button
                key={avatar.id}
                type="button"
                aria-label={avatar.name}
                aria-pressed={selected}
                title={avatar.name}
                onClick={() => select({ kind: "builtin", id: avatar.id })}
                className="group flex min-w-0 flex-col gap-xs rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
              >
                <span
                  className={`relative block aspect-square w-full overflow-hidden rounded-xl border-2 p-0.5 transition-colors ${
                    selected
                      ? "border-primary bg-primary/10"
                      : "border-transparent group-hover:border-outline-variant/60"
                  }`}
                >
                  <img
                    src={avatar.src}
                    alt=""
                    loading="lazy"
                    draggable={false}
                    style={{ objectPosition: avatar.position }}
                    className="h-full w-full rounded-lg object-cover"
                  />
                  {selected ? (
                    <span className="absolute bottom-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-primary text-on-primary">
                      <Icon name="check" className="text-[12px]" />
                    </span>
                  ) : null}
                </span>
                <span
                  className={`w-full truncate text-center text-label-md leading-5 ${
                    selected ? "text-primary" : "text-on-surface-variant"
                  }`}
                >
                  {avatar.name}
                </span>
              </button>
            );
          })}
      </div>
      <p className="text-label-md leading-5 text-on-surface-variant">
        {selectedAvatar ? `已选：${selectedAvatar.name}` : "已选：本地图片"}
      </p>
      <div className="flex flex-wrap items-center gap-sm">
        <button
          type="button"
          disabled={processing}
          onClick={() => inputRef.current?.click()}
          className={`${buttonClass} border border-outline-variant/45 text-on-surface hover:bg-surface-variant/50`}
        >
          {processing ? "正在处理图片…" : "选择本地图片"}
        </button>
        <button
          type="button"
          onClick={() => select(null)}
          className={`${buttonClass} text-on-surface-variant hover:bg-surface-variant/50`}
        >
          恢复默认
        </button>
        <input
          ref={inputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp"
          aria-label="选择本地头像图片"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void importImage(file);
          }}
        />
      </div>
      <p className="-mt-sm text-body-sm text-on-surface-variant">
        支持 JPG、PNG、WebP，最大 5 MB；图片将居中裁切为方形。
      </p>
      {error ? (
        <p role="alert" className="text-body-sm text-error">
          {error}
        </p>
      ) : null}
      <div className="flex items-center justify-end gap-sm border-t border-outline-variant/15 pt-sm">
        <button
          type="button"
          onClick={onClose}
          className={`${buttonClass} text-on-surface-variant hover:bg-surface-variant/50`}
        >
          取消
        </button>
        <button
          type="button"
          disabled={processing}
          onClick={save}
          className={`${buttonClass} bg-primary text-on-primary hover:bg-primary/90`}
        >
          保存头像
        </button>
      </div>
    </section>
  );
}
