import { useEffect, useMemo, useState } from "react";
import {
  BUILTIN_SCENES,
  builtinScene,
  type BuiltinSceneId,
} from "../../lib/builtinPreview";
import {
  ContentRejectedError,
  parsePlanMarketError,
  updateMarketPlan,
  type MarketPlan,
  type PlanCategoryGroup,
} from "../../lib/planMarket";
import { DEFAULT_SHARE_AVATAR_ID } from "../../lib/shareAvatars";
import { useModalAccessibility } from "../../hooks/useModalAccessibility";
import { Icon } from "../Icon";
import SegmentedTabs from "../SegmentedTabs";
import ShareAvatarPicker from "../ShareAvatarPicker";
import PlanTagInput, { mergePlanTags } from "./PlanTagInput";

interface EditPlanModalProps {
  plan: MarketPlan | null;
  categories: PlanCategoryGroup[];
  onClose: () => void;
  onUnauthorized: () => void;
  onUpdated: (updated: MarketPlan) => void;
  showToast: (type: "success" | "error", text: string) => void;
}

const inputClass =
  "w-full h-9 px-sm rounded-md bg-surface-container-high border border-outline-variant/25 outline-none focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/30 text-body-sm text-on-surface transition-colors";
const textareaClass =
  "w-full px-sm py-sm rounded-md bg-surface-container-high border border-outline-variant/25 outline-none focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/30 text-body-sm text-on-surface transition-colors resize-none";

export default function EditPlanModal({
  plan,
  categories,
  onClose,
  onUnauthorized,
  onUpdated,
  showToast,
}: EditPlanModalProps) {
  const open = plan !== null;

  const [title, setTitle] = useState("");
  const [categoryKey, setCategoryKey] = useState("");
  const [panel, setPanel] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");
  const [description, setDescription] = useState("");
  const [previewScene, setPreviewScene] = useState<BuiltinSceneId>("deltaforce");
  const [avatarId, setAvatarId] = useState(DEFAULT_SHARE_AVATAR_ID);

  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{ field: string; message: string } | null>(
    null,
  );

  const modalRef = useModalAccessibility(open, onClose, true, !submitting);

  const enabledGroups = useMemo(
    () =>
      categories
        .map((g) => ({
          ...g,
          children: g.children.filter((c) => c.enabled !== false),
        }))
        .filter((g) => g.children.length > 0),
    [categories],
  );

  const categoryExistsInEnabled = useMemo(
    () =>
      enabledGroups.some((g) => g.children.some((c) => c.key === categoryKey)),
    [enabledGroups, categoryKey],
  );

  useEffect(() => {
    if (!plan) return;
    setTitle(plan.title);
    setCategoryKey(plan.categoryKey);
    setPanel(plan.panel);
    setTags([...plan.tags]);
    setTagDraft("");
    setDescription(plan.description);
    setPreviewScene(builtinScene(plan.previewScene));
    setAvatarId(plan.avatarId || DEFAULT_SHARE_AVATAR_ID);
    setSubmitting(false);
    setFormError(null);
    setFieldError(null);
  }, [plan]);

  if (!open || !plan) return null;

  const canSave = !submitting && title.trim().length > 0 && categoryKey.length > 0;

  const handleSave = async () => {
    if (!canSave) return;
    setFormError(null);
    setFieldError(null);

    const mergedTags = mergePlanTags(tags, tagDraft);
    if (mergedTags.error) {
      setFieldError({ field: "tags", message: mergedTags.error });
      return;
    }
    setTags(mergedTags.tags);
    setTagDraft("");

    setSubmitting(true);
    try {
      const updated = await updateMarketPlan(plan.id, {
        categoryKey,
        title: title.trim(),
        description: description.trim(),
        panel: panel.trim(),
        tags: mergedTags.tags,
        previewScene,
        avatarId,
      });
      showToast("success", "方案信息已更新");
      onUpdated(updated);
      onClose();
    } catch (err) {
      const parsed = parsePlanMarketError(err);
      if (parsed.code === "unauthorized") {
        onClose();
        onUnauthorized();
        return;
      }
      if (parsed instanceof ContentRejectedError) {
        const inputId = {
          title: "edit-plan-title-input",
          description: "edit-plan-description",
          panel: "edit-plan-panel",
          tags: "edit-plan-tags",
        }[parsed.field];
        if (inputId) {
          setFieldError({ field: parsed.field, message: parsed.message });
          requestAnimationFrame(() => document.getElementById(inputId)?.focus());
          return;
        }
        setFormError(parsed.message);
        return;
      }
      setFormError(parsed.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-components="EditPlanModal"
      data-name="edit-plan-modal"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-3 backdrop-blur-[2px] sm:p-5"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-plan-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="relative z-[110] flex w-[580px] max-w-[95vw] max-h-[90vh] flex-col overflow-hidden rounded-xl border border-outline-variant/25 bg-surface-container shadow-2xl animate-[slide-fade-up_0.24s_cubic-bezier(0.16,1,0.3,1)_forwards] motion-reduce:animate-none"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-md border-b border-outline-variant/15 px-lg pt-lg pb-md shrink-0">
          <div>
            <h2
              id="edit-plan-title"
              className="font-headline-sm text-headline-sm text-on-surface"
            >
              编辑方案信息
            </h2>
            <p className="mt-xs text-body-sm text-on-surface-variant">
              更新标题、分类、标签与说明文案
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label="关闭"
            className="rounded-md p-xs text-on-surface-variant hover:bg-surface-variant/60 hover:text-on-surface transition-colors disabled:opacity-40"
          >
            <Icon name="close" className="text-[20px]" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
          <div className="space-y-lg px-lg py-lg">
            {/* 只读参数锁定提示条 */}
            <div
              data-name="edit-plan-lock-banner"
              className="space-y-xs rounded-lg border border-outline-variant/25 bg-surface-container-high/50 px-md py-sm"
            >
              <div className="flex items-start gap-xs text-[12px] leading-relaxed text-on-surface-variant">
                <Icon name="lock" className="mt-0.5 shrink-0 text-[15px] text-primary" />
                <span>
                  为防止方案参数被调包，色彩参数、分辨率与关联 ICC 发布后不可修改；如需调整参数请删除后重新发布。
                </span>
              </div>
              <div className="flex flex-wrap gap-x-md gap-y-1 pl-5 text-[11px] text-on-surface-variant/80 tabular-nums">
                <span>亮度 {plan.color.brightness}</span>
                <span>对比度 {plan.color.contrast}</span>
                <span>Gamma {plan.color.gamma}</span>
                <span>数字振动 {plan.color.digitalVibrance}</span>
                <span>
                  RGB {plan.color.rgbR}/{plan.color.rgbG}/{plan.color.rgbB}
                </span>
                {plan.resolution ? <span>分辨率 {plan.resolution}</span> : null}
                {plan.iccName ? <span>ICC: {plan.iccName}</span> : null}
              </div>
            </div>

            {/* 标题 + 两级分类 */}
            <div className="grid grid-cols-1 gap-md sm:grid-cols-[1fr_200px]">
              <div>
                <label
                  htmlFor="edit-plan-title-input"
                  className="mb-1.5 block font-label-md text-label-md text-on-surface-variant"
                >
                  方案标题 <span className="text-error">*</span>
                </label>
                <input
                  id="edit-plan-title-input"
                  value={title}
                  disabled={submitting}
                  maxLength={200}
                  aria-invalid={fieldError?.field === "title"}
                  onChange={(e) => {
                    setTitle(e.target.value);
                    if (fieldError?.field === "title") setFieldError(null);
                  }}
                  className={`${inputClass} ${
                    fieldError?.field === "title" ? "!border-error/70" : ""
                  }`}
                />
                {fieldError?.field === "title" ? (
                  <p role="alert" className="mt-1 text-[11px] leading-relaxed text-error">
                    {fieldError.message}
                  </p>
                ) : null}
              </div>

              <div>
                <label
                  htmlFor="edit-plan-category"
                  className="mb-1.5 block font-label-md text-label-md text-on-surface-variant"
                >
                  方案分类 <span className="text-error">*</span>
                </label>
                <select
                  id="edit-plan-category"
                  value={categoryKey}
                  disabled={submitting}
                  onChange={(e) => setCategoryKey(e.target.value)}
                  className={inputClass}
                >
                  {!categoryExistsInEnabled && categoryKey ? (
                    <option value={categoryKey} disabled>
                      {plan.categoryName || categoryKey}（当前已停用，请重选）
                    </option>
                  ) : null}
                  {enabledGroups.map((group) => (
                    <optgroup key={group.key} label={group.name}>
                      {group.children.map((child) => (
                        <option key={child.key} value={child.key}>
                          {child.name}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>
            </div>

            {/* 预览场景 */}
            <div className="flex flex-wrap items-center justify-between gap-sm rounded-lg border border-outline-variant/20 bg-surface-container-high/30 px-md py-sm">
              <div>
                <div className="font-label-md text-label-md text-on-surface">
                  内置预览场景
                </div>
                <p className="mt-0.5 text-[11px] text-on-surface-variant">
                  决定广场卡片与详情页默认展示的游戏参考画面
                </p>
              </div>
              <SegmentedTabs
                items={BUILTIN_SCENES.map((item) => ({ id: item.id, label: item.game }))}
                value={previewScene}
                onChange={setPreviewScene}
                disabled={submitting}
                variant="surface"
                size="sm"
                ariaLabel="选择内置预览场景"
                className="relative shrink-0"
              />
            </div>

            {/* 内置头像 */}
            <ShareAvatarPicker
              value={avatarId}
              onChange={setAvatarId}
              disabled={submitting}
            />

            {/* 显示器型号 */}
            <div>
              <label
                htmlFor="edit-plan-panel"
                className="mb-1.5 block font-label-md text-label-md text-on-surface-variant"
              >
                适用显示器型号 <span className="text-on-surface-variant/60">（可选）</span>
              </label>
              <input
                id="edit-plan-panel"
                value={panel}
                disabled={submitting}
                maxLength={100}
                placeholder="例如：ROG XG27AQ / IPS 通用"
                aria-invalid={fieldError?.field === "panel"}
                onChange={(e) => {
                  setPanel(e.target.value);
                  if (fieldError?.field === "panel") setFieldError(null);
                }}
                className={`${inputClass} ${
                  fieldError?.field === "panel" ? "!border-error/70" : ""
                }`}
              />
              {fieldError?.field === "panel" ? (
                <p role="alert" className="mt-1 text-[11px] leading-relaxed text-error">
                  {fieldError.message}
                </p>
              ) : null}
            </div>

            {/* 标签 */}
            <PlanTagInput
              id="edit-plan-tags"
              tags={tags}
              draft={tagDraft}
              onTagsChange={setTags}
              onDraftChange={setTagDraft}
              disabled={submitting}
              error={fieldError?.field === "tags" ? fieldError.message : null}
              onClearError={() => {
                if (fieldError?.field === "tags") setFieldError(null);
              }}
            />

            {/* 方案说明 */}
            <div>
              <label
                htmlFor="edit-plan-description"
                className="mb-1.5 block font-label-md text-label-md text-on-surface-variant"
              >
                方案说明 <span className="text-on-surface-variant/60">（可选）</span>
              </label>
              <textarea
                id="edit-plan-description"
                value={description}
                disabled={submitting}
                maxLength={2000}
                rows={3}
                aria-invalid={fieldError?.field === "description"}
                onChange={(e) => {
                  setDescription(e.target.value);
                  if (fieldError?.field === "description") setFieldError(null);
                }}
                className={`${textareaClass} ${
                  fieldError?.field === "description" ? "!border-error/70" : ""
                }`}
              />
              {fieldError?.field === "description" ? (
                <p role="alert" className="mt-1 text-[11px] leading-relaxed text-error">
                  {fieldError.message}
                </p>
              ) : null}
            </div>

            {formError ? (
              <div
                role="alert"
                className="flex items-start gap-xs rounded-md bg-error/10 px-md py-sm text-body-sm text-error"
              >
                <Icon name="error" className="mt-0.5 shrink-0 text-[16px]" />
                <span>{formError}</span>
              </div>
            ) : null}
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-end gap-sm border-t border-outline-variant/15 bg-surface-container px-lg py-md">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="h-9 rounded-md px-md font-label-md text-label-md text-on-surface-variant hover:bg-surface-variant/50 transition-colors disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="button"
            data-name="edit-plan-submit-button"
            disabled={!canSave || !categoryExistsInEnabled}
            onClick={() => void handleSave()}
            className="h-9 rounded-md bg-primary px-lg font-label-md text-label-md text-on-primary shadow-sm hover:brightness-110 transition-all disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          >
            {submitting ? "保存中…" : "保存修改"}
          </button>
        </div>
      </div>
    </div>
  );
}
