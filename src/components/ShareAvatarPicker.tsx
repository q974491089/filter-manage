import { useEffect, useState } from "react";
import { useAvatarCatalog } from "../hooks/useAvatarCatalog";
import { sharedAvatar } from "../lib/shareAvatars";
import { Icon } from "./Icon";

interface ShareAvatarPickerProps {
  value: string;
  onChange: (identifier: string) => void;
  disabled?: boolean;
}

export default function ShareAvatarPicker({
  value,
  onChange,
  disabled,
}: ShareAvatarPickerProps) {
  const catalog = useAvatarCatalog({ refreshOnMount: true });
  const avatar = sharedAvatar(value);
  const [expanded, setExpanded] = useState(false);
  const [category, setCategory] = useState(
    avatar?.category ?? catalog.categories[0]?.id ?? "beach",
  );

  useEffect(() => {
    if (
      catalog.categories.length > 0 &&
      !catalog.categories.some((item) => item.id === category)
    ) {
      setCategory(catalog.categories[0].id);
    }
  }, [catalog.categories, category]);

  return (
    <section
      aria-labelledby="share-avatar-title"
      className="rounded-lg border border-outline-variant/25 bg-surface-container-high/40 p-sm"
    >
      <div className="flex items-center gap-sm">
        {avatar ? (
          <img
            src={avatar.src}
            alt="分享头像预览"
            width={40}
            height={40}
            draggable={false}
            style={{ objectPosition: avatar.position }}
            className="h-10 w-10 shrink-0 rounded-full border border-outline-variant/40 object-cover"
          />
        ) : null}
        <div className="min-w-0 flex-1">
          <h3
            id="share-avatar-title"
            className="text-label-md font-medium text-on-surface"
          >
            分享头像 · {avatar?.name}
          </h3>
          <p className="mt-0.5 text-[11px] text-on-surface-variant">
            与这条分享一起展示，本地图片不会公开。
          </p>
        </div>
        <button
          type="button"
          disabled={disabled}
          aria-expanded={expanded}
          aria-controls="share-avatar-options"
          onClick={() => {
            if (!expanded && avatar) setCategory(avatar.category);
            setExpanded(!expanded);
          }}
          className="min-h-9 rounded-md px-sm text-label-md text-primary hover:bg-primary/10 disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
        >
          {expanded ? "收起头像" : "更换分享头像"}
        </button>
      </div>
      {expanded ? (
        <div id="share-avatar-options" className="mt-sm space-y-sm">
          <div
            role="group"
            aria-label="分享头像分类"
            className="flex gap-xs overflow-x-auto rounded-md bg-surface-container p-xs"
          >
            {catalog.categories.map((item) => (
              <button
                key={item.id}
                type="button"
                disabled={disabled}
                aria-pressed={category === item.id}
                onClick={() => setCategory(item.id)}
                className={`min-h-9 flex-1 whitespace-nowrap rounded-md px-sm text-label-md focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${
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
            aria-label="内置分享头像"
            className="grid grid-cols-4 gap-sm"
          >
            {catalog.items
              .filter((item) => item.category === category)
              .map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={disabled}
                  aria-label={`分享头像：${item.name}`}
                  aria-pressed={item.id === value}
                  onClick={() => onChange(item.id)}
                  className="group flex min-w-0 flex-col gap-xs rounded-lg disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
                >
                  <span
                    className={`relative block aspect-square w-full overflow-hidden rounded-xl border-2 p-0.5 ${
                      item.id === value
                        ? "border-primary bg-primary/10"
                        : "border-transparent group-hover:border-outline-variant/60"
                    }`}
                  >
                    <img
                      src={item.src}
                      alt=""
                      loading="lazy"
                      draggable={false}
                      style={{ objectPosition: item.position }}
                      className="h-full w-full rounded-lg object-cover"
                    />
                    {item.id === value ? (
                      <span className="absolute bottom-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-primary text-on-primary">
                        <Icon name="check" className="text-[12px]" />
                      </span>
                    ) : null}
                  </span>
                  <span
                    className={`w-full truncate text-center text-[11px] ${
                      item.id === value
                        ? "text-primary"
                        : "text-on-surface-variant"
                    }`}
                  >
                    {item.name}
                  </span>
                </button>
              ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}
