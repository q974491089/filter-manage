import { useEffect, useState } from "react";
import {
  PLAN_REPORT_REASONS,
  parsePlanMarketError,
  reportMarketPlan,
  type MarketPlan,
  type ReportReasonCode,
} from "../../lib/planMarket";
import { useModalAccessibility } from "../../hooks/useModalAccessibility";
import { Icon } from "../Icon";

interface ReportPlanModalProps {
  open: boolean;
  plan: MarketPlan | null;
  onClose: () => void;
  onUnauthorized: () => void;
  showToast: (type: "success" | "error", text: string) => void;
}

export default function ReportPlanModal({
  open,
  plan,
  onClose,
  onUnauthorized,
  showToast,
}: ReportPlanModalProps) {
  const [reasonCode, setReasonCode] = useState<ReportReasonCode>("spam_ad");
  const [detail, setDetail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const modalRef = useModalAccessibility(open, onClose, true, !submitting);

  useEffect(() => {
    if (!open) return;
    setReasonCode("spam_ad");
    setDetail("");
    setError(null);
    setSubmitting(false);
  }, [open, plan?.id]);

  if (!open || !plan) return null;

  const handleSubmit = async () => {
    if (submitting) return;
    const trimmed = detail.trim();
    if (reasonCode === "other" && trimmed.length === 0) {
      setError("选择「其他问题」时请简要说明举报原因");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await reportMarketPlan(plan.id, {
        reasonCode,
        ...(trimmed ? { detail: trimmed } : {}),
      });
      showToast("success", "举报已提交，我们会尽快核实处理");
      onClose();
    } catch (err) {
      const parsed = parsePlanMarketError(err);
      if (parsed.code === "unauthorized") {
        onClose();
        onUnauthorized();
        return;
      }
      if (parsed.code === "duplicate") {
        setError("你已经举报过该方案，我们会尽快处理");
        return;
      }
      setError(parsed.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      data-components="ReportPlanModal"
      data-name="report-plan-modal"
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/60 p-4 backdrop-blur-[2px]"
      onClick={() => {
        if (!submitting) onClose();
      }}
    >
      <div
        ref={modalRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="report-plan-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        className="z-[130] flex w-[460px] max-w-[94vw] max-h-[88vh] flex-col overflow-hidden rounded-xl border border-outline-variant/25 bg-surface-container shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-md border-b border-outline-variant/15 px-lg pt-lg pb-md shrink-0">
          <div className="min-w-0">
            <h2
              id="report-plan-title"
              className="font-headline-sm text-headline-sm text-on-surface"
            >
              举报方案
            </h2>
            <p className="mt-xs truncate text-body-sm text-on-surface-variant">
              {plan.title}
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
        <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar px-lg py-md space-y-md">
          <fieldset className="space-y-xs">
            <legend className="mb-sm font-label-md text-label-md text-on-surface-variant">
              请选择举报原因 <span className="text-error">*</span>
            </legend>
            {PLAN_REPORT_REASONS.map((item) => {
              const checked = reasonCode === item.code;
              return (
                <label
                  key={item.code}
                  className={`flex cursor-pointer items-start gap-sm rounded-lg border px-md py-sm transition-colors ${
                    checked
                      ? "border-primary/50 bg-primary/10"
                      : "border-outline-variant/20 bg-surface-container-high/40 hover:bg-surface-container-high"
                  }`}
                >
                  <input
                    type="radio"
                    name="plan-report-reason"
                    value={item.code}
                    checked={checked}
                    disabled={submitting}
                    onChange={() => {
                      setReasonCode(item.code);
                      setError(null);
                    }}
                    className="mt-1 accent-primary"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="font-label-md text-label-md text-on-surface">
                      {item.label}
                    </div>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-on-surface-variant">
                      {item.description}
                    </p>
                  </div>
                </label>
              );
            })}
          </fieldset>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label
                htmlFor="report-plan-detail"
                className="font-label-md text-label-md text-on-surface-variant"
              >
                补充说明{" "}
                <span className="text-on-surface-variant/60">
                  {reasonCode === "other" ? "（必填）" : "（可选）"}
                </span>
              </label>
              <span className="text-[11px] text-on-surface-variant/60 tabular-nums">
                {detail.length}/500
              </span>
            </div>
            <textarea
              id="report-plan-detail"
              value={detail}
              onChange={(e) => {
                setDetail(e.target.value);
                setError(null);
              }}
              maxLength={500}
              rows={3}
              disabled={submitting}
              placeholder="请补充具体问题，帮助管理员更快核实…"
              className="w-full resize-none rounded-md border border-outline-variant/25 bg-surface-container-high px-sm py-sm text-body-sm text-on-surface placeholder:text-on-surface-variant/60 outline-none focus:border-primary/60 focus-visible:ring-2 focus-visible:ring-primary/30 transition-colors"
            />
          </div>

          {error ? (
            <div
              role="alert"
              className="flex items-start gap-xs rounded-md bg-error/10 px-md py-sm text-body-sm text-error"
            >
              <Icon name="error" className="mt-0.5 shrink-0 text-[16px]" />
              <span>{error}</span>
            </div>
          ) : null}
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
            disabled={submitting}
            onClick={() => void handleSubmit()}
            className="h-9 rounded-md bg-error px-lg font-label-md text-label-md text-on-error hover:brightness-110 transition-all disabled:opacity-50"
          >
            {submitting ? "提交中…" : "提交举报"}
          </button>
        </div>
      </div>
    </div>
  );
}
