import { useEffect, useMemo, useRef, useState } from "react";
import type { AuthSession } from "../../lib/auth";
import {
  DEFAULT_PREVIEW_SCENE,
  type BuiltinSceneId,
} from "../../lib/builtinPreview";
import { debugNote } from "../../lib/debug";
import { base64ToBytes, sha256Hex, uploadToGateway } from "../../lib/gatewayUpload";
import { invoke } from "../../lib/ipc";
import { formatBytes } from "../../lib/planImport";
import {
  ContentRejectedError,
  checkMarketPlanIcc,
  createMarketPlan,
  parsePlanMarketError,
  requestPlanUploadToken,
  type MarketPlan,
  type PlanCategoryGroup,
  type PlanColorParams,
} from "../../lib/planMarket";
import {
  DEFAULT_SHARE_AVATAR_ID,
  defaultShareAvatarId,
} from "../../lib/shareAvatars";
import { useModalAccessibility } from "../../hooks/useModalAccessibility";
import BuiltinPreviewPicker from "../BuiltinPreviewPicker";
import { Icon } from "../Icon";
import ShareAvatarPicker from "../ShareAvatarPicker";
import PlanTagInput, { mergePlanTags } from "./PlanTagInput";
import type { LocalPlanConfig } from "./PlanMarketView";

interface PublishPlanModalProps {
  open: boolean;
  categories: PlanCategoryGroup[];
  configs: LocalPlanConfig[];
  currentColor: PlanColorParams;
  currentResolution: string | null;
  activeProfile: string;
  session: AuthSession | null;
  onClose: () => void;
  onUnauthorized: () => void;
  onPublished: (plan: MarketPlan) => void;
  showToast: (type: "success" | "error", text: string) => void;
}

const NO_ICC_SENTINELS = new Set(["", "Default", "Default.icc"]);
const CURRENT_SOURCE = "__current__";

type IccCheckState =
  | "none"
  | "checking"
  | "in-library"
  | "needs-upload"
  | "missing-local"
  | "params-only"
  | "error";

interface LoadedIccData {
  name: string;
  base64: string;
  sha256: string;
  sizeBytes: number;
}

const inputClass =
  "w-full h-9 px-sm rounded-md bg-surface-container-high border border-outline-variant/25 outline-none focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/30 text-body-sm text-on-surface transition-colors";
const textareaClass =
  "w-full px-sm py-sm rounded-md bg-surface-container-high border border-outline-variant/25 outline-none focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/30 text-body-sm text-on-surface transition-colors resize-none";

function firstEnabledCategoryKey(groups: PlanCategoryGroup[]): string {
  for (const group of groups) {
    for (const child of group.children) {
      if (child.enabled !== false) return child.key;
    }
  }
  return "";
}

export default function PublishPlanModal({
  open,
  categories,
  configs,
  currentColor,
  currentResolution,
  activeProfile,
  session,
  onClose,
  onUnauthorized,
  onPublished,
  showToast,
}: PublishPlanModalProps) {
  const [sourceKey, setSourceKey] = useState<string>(CURRENT_SOURCE);
  const [sourceLoading, setSourceLoading] = useState(false);
  const [sourceColor, setSourceColor] = useState<PlanColorParams>(currentColor);
  const [sourceResolution, setSourceResolution] = useState<string>(currentResolution ?? "");
  const [sourceIccName, setSourceIccName] = useState<string>("");

  const [title, setTitle] = useState("");
  const [categoryKey, setCategoryKey] = useState("");
  const [previewScene, setPreviewScene] = useState<BuiltinSceneId>(DEFAULT_PREVIEW_SCENE);
  const [avatarId, setAvatarId] = useState(DEFAULT_SHARE_AVATAR_ID);
  const [panel, setPanel] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");
  const [description, setDescription] = useState("");

  const [iccState, setIccState] = useState<IccCheckState>("none");
  const [iccNote, setIccNote] = useState("");
  const [iccData, setIccData] = useState<LoadedIccData | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [stage, setStage] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<{ field: string; message: string } | null>(
    null,
  );

  const modalRef = useModalAccessibility(open, onClose, true, !submitting);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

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

  // 打开弹窗时重置表单状态
  useEffect(() => {
    if (!open) return;
    setSourceKey(CURRENT_SOURCE);
    setSourceLoading(false);
    setSourceColor(currentColor);
    setSourceResolution(currentResolution ?? "");
    const cleanProfile = NO_ICC_SENTINELS.has(activeProfile) ? "" : activeProfile;
    setSourceIccName(cleanProfile);

    setTitle("");
    setCategoryKey(firstEnabledCategoryKey(categories));
    setPreviewScene(DEFAULT_PREVIEW_SCENE);
    setAvatarId(defaultShareAvatarId(session));
    setPanel("");
    setTags([]);
    setTagDraft("");
    setDescription("");
    setSubmitting(false);
    setStage("");
    setFormError(null);
    setFieldError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 分类晚于弹窗加载完成时自动补选第一个可用子分类
  useEffect(() => {
    if (!open || categoryKey) return;
    const first = firstEnabledCategoryKey(enabledGroups);
    if (first) setCategoryKey(first);
  }, [open, categoryKey, enabledGroups]);

  // 切换方案来源：当前参数 vs 本机已保存方案
  useEffect(() => {
    if (!open) return;
    if (sourceKey === CURRENT_SOURCE) {
      setSourceLoading(false);
      setSourceColor(currentColor);
      setSourceResolution(currentResolution ?? "");
      setSourceIccName(NO_ICC_SENTINELS.has(activeProfile) ? "" : activeProfile);
      return;
    }

    const presetName = sourceKey.startsWith("preset:")
      ? sourceKey.slice("preset:".length)
      : sourceKey;
    let cancelled = false;
    setSourceLoading(true);
    setFormError(null);
    void invoke<LocalPlanConfig>("load_config", { name: presetName })
      .then((cfg) => {
        if (cancelled) return;
        setSourceColor({
          brightness: cfg.brightness,
          contrast: cfg.contrast,
          gamma: cfg.gamma,
          digitalVibrance: cfg.digital_vibrance,
          rgbR: cfg.rgb_r ?? 0,
          rgbG: cfg.rgb_g ?? 0,
          rgbB: cfg.rgb_b ?? 0,
        });
        setSourceResolution(cfg.resolution ?? "");
        const rawIcc = cfg.icc_profile ?? "";
        setSourceIccName(NO_ICC_SENTINELS.has(rawIcc) ? "" : rawIcc);
        setTitle(cfg.name);
      })
      .catch((err) => {
        if (cancelled) return;
        setFormError(`读取本地方案失败：${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (!cancelled) setSourceLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, sourceKey]);

  // 检测关联 ICC：读本机字节 → 算 SHA-256 → 调 check-icc（未存在则提交时再直传）
  useEffect(() => {
    if (!open) return;
    if (!sourceIccName) {
      setIccState("none");
      setIccNote("");
      setIccData(null);
      return;
    }

    let cancelled = false;
    setIccState("checking");
    setIccNote("");
    setIccData(null);
    void (async () => {
      let file: { name: string; sizeBytes: number; base64: string };
      try {
        file = await invoke<{ name: string; sizeBytes: number; base64: string }>(
          "read_icc_file",
          { name: sourceIccName },
        );
      } catch (err) {
        if (cancelled) return;
        const msg = err instanceof Error ? err.message : String(err);
        debugNote(`发布方案读取本机 ICC 失败：${msg}`);
        setIccState("missing-local");
        setIccNote(msg);
        return;
      }

      if (cancelled) return;
      try {
        const bytes = base64ToBytes(file.base64);
        const sha = await sha256Hex(bytes.buffer as ArrayBuffer);
        if (cancelled) return;
        setIccData({
          name: sourceIccName,
          base64: file.base64,
          sha256: sha,
          sizeBytes: file.sizeBytes,
        });
        const exists = await checkMarketPlanIcc(sha);
        if (cancelled) return;
        setIccState(exists ? "in-library" : "needs-upload");
      } catch (err) {
        if (cancelled) return;
        const parsed = parsePlanMarketError(err);
        if (parsed.code === "unauthorized") {
          onCloseRef.current();
          onUnauthorizedRef.current();
          return;
        }
        setIccState("error");
        setIccNote(parsed.message);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [open, sourceIccName]);

  if (!open) return null;

  const willAttachIcc =
    (iccState === "in-library" || iccState === "needs-upload") && iccData !== null;
  const blockedByIcc =
    iccState === "checking" || iccState === "missing-local" || iccState === "error";
  const canSubmit =
    !submitting &&
    !sourceLoading &&
    !blockedByIcc &&
    title.trim().length > 0 &&
    categoryKey.length > 0;

  const summaryPairs: Array<[string, string]> = [
    ["亮度", String(sourceColor.brightness)],
    ["对比度", String(sourceColor.contrast)],
    ["Gamma", String(sourceColor.gamma)],
    ["数字振动", String(sourceColor.digitalVibrance)],
    ["RGB", `${sourceColor.rgbR} / ${sourceColor.rgbG} / ${sourceColor.rgbB}`],
    ["分辨率", sourceResolution || "不调整"],
  ];

  const handleSubmit = async () => {
    if (!canSubmit) return;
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
      let iccSha256 = "";
      let iccName = "";
      if (willAttachIcc && iccData) {
        if (iccState === "needs-upload") {
          setStage("正在申请上传令牌…");
          const tokens = await requestPlanUploadToken();
          const bytes = base64ToBytes(iccData.base64);
          if (tokens.maxIccBytes > 0 && bytes.byteLength > tokens.maxIccBytes) {
            throw new Error(
              `ICC 文件体积（${formatBytes(bytes.byteLength)}）超过上限（${formatBytes(tokens.maxIccBytes)}）`,
            );
          }
          setStage("正在上传 ICC 文件…");
          await uploadToGateway(
            `${tokens.gatewayUrl}/v1/icc`,
            tokens.iccToken,
            iccData.sha256,
            bytes.buffer as ArrayBuffer,
            "application/vnd.iccprofile",
          );
          setIccState("in-library");
          debugNote(`发布方案上传 ICC 完成：${iccData.name}`);
        }
        iccSha256 = iccData.sha256;
        iccName = iccData.name;
      }

      setStage("正在发布方案…");
      const created = await createMarketPlan({
        categoryKey,
        title: title.trim(),
        description: description.trim(),
        color: sourceColor,
        resolution: sourceResolution.trim(),
        iccSha256,
        iccName,
        panel: panel.trim(),
        tags: mergedTags.tags,
        previewScene,
        avatarId,
      });

      debugNote(`发布广场方案成功：「${created.title}」(${created.id})`);
      showToast("success", "方案发布成功，已上架到方案广场");
      onPublished(created);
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
          title: "publish-plan-title-input",
          description: "publish-plan-description",
          panel: "publish-plan-panel",
          tags: "publish-plan-tags",
        }[parsed.field];
        if (inputId) {
          setFieldError({ field: parsed.field, message: parsed.message });
          requestAnimationFrame(() => document.getElementById(inputId)?.focus());
          return;
        }
        setFormError(parsed.message);
        return;
      }
      if (parsed.code === "rate_limited") {
        setFormError(parsed.message);
        showToast("error", parsed.message);
        return;
      }
      setFormError(parsed.message);
    } finally {
      setSubmitting(false);
      setStage("");
    }
  };

  return (
    <div
      data-components="PublishPlanModal"
      data-name="publish-plan-modal"
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-3 backdrop-blur-[2px] sm:p-5"
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="publish-plan-title"
        tabIndex={-1}
        className="relative z-[110] flex w-[620px] max-w-[95vw] max-h-[92vh] flex-col overflow-hidden rounded-xl border border-outline-variant/25 bg-surface-container animate-[slide-fade-up_0.24s_cubic-bezier(0.16,1,0.3,1)_forwards] motion-reduce:animate-none"
      >
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-28"
          style={{
            backgroundImage:
              "radial-gradient(120% 120% at 50% 0%, rgb(var(--color-primary) / 0.07), transparent 62%)",
          }}
        />

        {/* Header */}
        <div className="relative flex items-start justify-between gap-md border-b border-outline-variant/15 px-lg pt-lg pb-md shrink-0">
          <div>
            <h2
              id="publish-plan-title"
              className="font-headline-sm text-headline-sm text-on-surface"
            >
              发布方案到广场
            </h2>
            <p className="mt-xs text-body-sm text-on-surface-variant">
              一键带出当前参数或本地已保存方案，发布后立即可被所有用户发现与导入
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
        <div className="relative flex-1 min-h-0 overflow-y-auto custom-scrollbar">
          <div className="space-y-lg px-lg py-lg">
            {/* 来源选择 */}
            <div>
              <label
                htmlFor="publish-plan-source"
                className="mb-1.5 block font-label-md text-label-md text-on-surface-variant"
              >
                方案参数来源
              </label>
              <select
                id="publish-plan-source"
                value={sourceKey}
                disabled={submitting}
                onChange={(e) => setSourceKey(e.target.value)}
                className={inputClass}
              >
                <option value={CURRENT_SOURCE}>当前正在调节的参数</option>
                {configs.length > 0 ? (
                  <optgroup label="本机已保存方案">
                    {configs.map((cfg) => (
                      <option key={cfg.name} value={`preset:${cfg.name}`}>
                        {cfg.name}
                      </option>
                    ))}
                  </optgroup>
                ) : null}
              </select>
            </div>

            {/* 只读参数摘要 */}
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="font-label-md text-label-md text-on-surface-variant">
                  将发布的参数（只读）
                </span>
                {sourceLoading ? (
                  <span className="text-[11px] text-primary">读取方案中…</span>
                ) : null}
              </div>
              <div className="grid grid-cols-2 gap-x-md gap-y-1.5 rounded-md bg-surface-container-high/50 px-md py-sm sm:grid-cols-3">
                {summaryPairs.map(([k, v]) => (
                  <div key={k} className="flex min-w-0 items-baseline justify-between gap-sm">
                    <span className="shrink-0 text-[11px] text-on-surface-variant">{k}</span>
                    <span className="truncate font-label-md text-label-md font-medium text-on-surface tabular-nums">
                      {v}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* ICC 检测状态区（仅方案含 ICC 时展示） */}
            {sourceIccName ? (
              <div
                data-name="publish-icc-status"
                className={`rounded-md px-md py-sm text-[12px] transition-colors ${
                  iccState === "in-library"
                    ? "bg-tertiary/10 text-tertiary"
                    : iccState === "missing-local" || iccState === "error"
                      ? "bg-error/10 text-error"
                      : iccState === "checking"
                        ? "bg-primary/10 text-primary"
                        : "bg-surface-container-high/60 text-on-surface"
                }`}
              >
                <div className="flex items-start justify-between gap-sm">
                  <div className="flex items-center gap-xs font-label-md text-label-md">
                    <Icon
                      name={
                        iccState === "in-library"
                          ? "check_circle"
                          : iccState === "missing-local" || iccState === "error"
                            ? "error"
                            : "layers"
                      }
                      filled={iccState === "in-library" || iccState === "missing-local"}
                      className="text-[15px]"
                    />
                    <span>关联 ICC 文件</span>
                  </div>
                  <span
                    title={sourceIccName}
                    className="max-w-[60%] truncate font-mono text-[11px] opacity-80"
                  >
                    {sourceIccName}
                    {iccData ? `（${formatBytes(iccData.sizeBytes)}）` : ""}
                  </span>
                </div>

                <p className="mt-1 text-[11px] leading-relaxed opacity-90">
                  {iccState === "checking"
                    ? "正在校验本机 ICC 并检查云端库…"
                    : iccState === "in-library"
                      ? "✓ 该 ICC 文件已在云端库中，无需重复上传"
                      : iccState === "needs-upload"
                        ? "提交发布时将自动上传该 ICC 文件到云端库"
                        : iccState === "params-only"
                          ? "已按你的选择忽略缺失的 ICC，仅发布色彩参数与分辨率"
                          : iccState === "missing-local"
                            ? `本机未找到该 ICC 文件（${iccNote}）。你可以改为仅发布纯参数方案，或取消后先补齐文件。`
                            : `检查 ICC 失败：${iccNote}`}
                </p>

                {iccState === "missing-local" || iccState === "error" ? (
                  <div className="mt-sm flex gap-sm">
                    <button
                      type="button"
                      onClick={() => {
                        setIccState("params-only");
                        setIccData(null);
                      }}
                      className="h-8 rounded-md border border-outline-variant/45 bg-surface-container px-md font-label-md text-label-md text-on-surface hover:bg-surface-container-high transition-colors"
                    >
                      忽略 ICC，改为纯参数发布
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}

            {/* 实时内置预览 */}
            <div>
              <p className="mb-sm font-label-md text-label-md text-on-surface-variant">
                效果预览{" "}
                <span className="text-on-surface-variant/60">
                  · 选择最能体现这套方案特点的游戏场景
                </span>
              </p>
              <BuiltinPreviewPicker
                scene={previewScene}
                onChange={setPreviewScene}
                settings={sourceColor}
                iccBase64={willAttachIcc ? iccData?.base64 : null}
                disabled={submitting}
              />
            </div>

            {/* 标题 + 两级分类 */}
            <div className="grid grid-cols-1 gap-md sm:grid-cols-[1fr_200px]">
              <div>
                <label
                  htmlFor="publish-plan-title-input"
                  className="mb-1.5 block font-label-md text-label-md text-on-surface-variant"
                >
                  方案标题 <span className="text-error">*</span>
                </label>
                <input
                  id="publish-plan-title-input"
                  value={title}
                  disabled={submitting}
                  maxLength={200}
                  placeholder="例如：CS2 暗部提亮竞技配置"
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
                  htmlFor="publish-plan-category"
                  className="mb-1.5 block font-label-md text-label-md text-on-surface-variant"
                >
                  方案分类 <span className="text-error">*</span>
                </label>
                <select
                  id="publish-plan-category"
                  value={categoryKey}
                  disabled={submitting || enabledGroups.length === 0}
                  onChange={(e) => setCategoryKey(e.target.value)}
                  className={inputClass}
                >
                  {enabledGroups.length === 0 ? (
                    <option value="">暂无可用分类</option>
                  ) : (
                    enabledGroups.map((group) => (
                      <optgroup key={group.key} label={group.name}>
                        {group.children.map((child) => (
                          <option key={child.key} value={child.key}>
                            {child.name}
                          </option>
                        ))}
                      </optgroup>
                    ))
                  )}
                </select>
              </div>
            </div>

            {/* 内置头像选择 */}
            <ShareAvatarPicker
              value={avatarId}
              onChange={setAvatarId}
              disabled={submitting}
            />

            {/* 适用显示器 */}
            <div>
              <label
                htmlFor="publish-plan-panel"
                className="mb-1.5 block font-label-md text-label-md text-on-surface-variant"
              >
                适用显示器型号 <span className="text-on-surface-variant/60">（可选）</span>
              </label>
              <input
                id="publish-plan-panel"
                value={panel}
                disabled={submitting}
                maxLength={100}
                placeholder="例如：ROG XG27AQ / 卓威 XL2546K / IPS 通用"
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
              id="publish-plan-tags"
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
                htmlFor="publish-plan-description"
                className="mb-1.5 block font-label-md text-label-md text-on-surface-variant"
              >
                方案说明 <span className="text-on-surface-variant/60">（可选）</span>
              </label>
              <textarea
                id="publish-plan-description"
                value={description}
                disabled={submitting}
                maxLength={2000}
                rows={3}
                placeholder="介绍这套方案的适用场景、显示器亮度/模式建议等…"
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
        <div className="relative flex shrink-0 items-center justify-between gap-sm border-t border-outline-variant/15 bg-surface-container px-lg py-md">
          <span className="mr-auto text-[11px] text-on-surface-variant">{stage}</span>
          <div className="flex items-center gap-sm">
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
              data-name="publish-plan-submit-button"
              disabled={!canSubmit}
              onClick={() => void handleSubmit()}
              className="h-9 rounded-md bg-primary px-lg font-label-md text-label-md text-on-primary shadow-sm hover:brightness-110 transition-all disabled:opacity-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              {submitting ? stage || "发布中…" : "确认发布"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
