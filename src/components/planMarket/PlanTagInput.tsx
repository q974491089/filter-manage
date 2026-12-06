import { Icon } from "../Icon";

export const MAX_PLAN_TAGS = 5;
export const MAX_PLAN_TAG_LEN = 30;

/** 合并已有标签与输入框草稿（按中英文逗号分隔、去重、校验长度与数量上限）。 */
export function mergePlanTags(
  existing: string[],
  draft: string,
): { tags: string[]; error: string | null } {
  const next: string[] = [];
  const seen = new Set<string>();
  const pushTag = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if ([...trimmed].length > MAX_PLAN_TAG_LEN) {
      return `单个标签不能超过 ${MAX_PLAN_TAG_LEN} 字`;
    }
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) return null;
    if (next.length >= MAX_PLAN_TAGS) {
      return `最多填写 ${MAX_PLAN_TAGS} 个标签`;
    }
    seen.add(lower);
    next.push(trimmed);
    return null;
  };

  for (const tag of existing) {
    const err = pushTag(tag);
    if (err) return { tags: next, error: err };
  }
  const parts = draft.split(/[,，]/);
  for (const part of parts) {
    const err = pushTag(part);
    if (err) return { tags: next, error: err };
  }
  return { tags: next, error: null };
}

interface PlanTagInputProps {
  id: string;
  tags: string[];
  draft: string;
  onTagsChange: (tags: string[]) => void;
  onDraftChange: (draft: string) => void;
  disabled?: boolean;
  error?: string | null;
  onClearError?: () => void;
}

export default function PlanTagInput({
  id,
  tags,
  draft,
  onTagsChange,
  onDraftChange,
  disabled = false,
  error = null,
  onClearError,
}: PlanTagInputProps) {
  const commitDraft = (raw: string) => {
    if (!raw.trim()) {
      onDraftChange("");
      return;
    }
    const merged = mergePlanTags(tags, raw);
    onTagsChange(merged.tags);
    onDraftChange("");
    if (!merged.error) onClearError?.();
  };

  return (
    <div data-components="PlanTagInput" data-name="plan-tag-input">
      <div className="mb-1.5 flex items-center justify-between">
        <label
          htmlFor={id}
          className="font-label-md text-label-md text-on-surface-variant"
        >
          标签{" "}
          <span className="text-on-surface-variant/60">
            （可选，回车或逗号添加，最多 {MAX_PLAN_TAGS} 个）
          </span>
        </label>
        <span className="text-[11px] text-on-surface-variant/60 tabular-nums">
          {tags.length}/{MAX_PLAN_TAGS}
        </span>
      </div>

      <div
        className={`flex flex-wrap items-center gap-1.5 rounded-md border bg-surface-container-high px-sm py-1.5 transition-colors focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-primary/30 ${
          error ? "border-error/70" : "border-outline-variant/25"
        }`}
      >
        {tags.map((tag) => (
          <span
            key={tag}
            className="inline-flex items-center gap-1 rounded bg-primary/15 px-2 py-0.5 text-[12px] text-primary"
          >
            <span className="max-w-[160px] truncate">{tag}</span>
            <button
              type="button"
              disabled={disabled}
              aria-label={`移除标签 ${tag}`}
              onClick={() => {
                onTagsChange(tags.filter((t) => t !== tag));
                onClearError?.();
              }}
              className="rounded-full p-0.5 hover:bg-primary/20 disabled:opacity-40"
            >
              <Icon name="close" className="text-[12px]" />
            </button>
          </span>
        ))}

        {tags.length < MAX_PLAN_TAGS ? (
          <input
            id={id}
            type="text"
            value={draft}
            disabled={disabled}
            maxLength={MAX_PLAN_TAG_LEN + 2}
            aria-invalid={Boolean(error)}
            placeholder={tags.length === 0 ? "如：暗部提亮、护眼、竞技" : "继续添加…"}
            onChange={(e) => {
              const val = e.target.value;
              onClearError?.();
              if (/[,，]/.test(val)) {
                commitDraft(val);
              } else {
                onDraftChange(val);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                commitDraft(draft);
              } else if (e.key === "Backspace" && !draft && tags.length > 0) {
                onTagsChange(tags.slice(0, -1));
                onClearError?.();
              }
            }}
            onBlur={() => {
              if (draft.trim()) commitDraft(draft);
            }}
            className="h-6 min-w-[120px] flex-1 bg-transparent text-body-sm text-on-surface placeholder:text-on-surface-variant/60 outline-none"
          />
        ) : null}
      </div>

      {error ? (
        <p role="alert" className="mt-1 text-[11px] leading-relaxed text-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}
