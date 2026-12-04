interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  size?: "sm" | "md";
  disabled?: boolean;
  loading?: boolean;
}

function Toggle({ checked, onChange, size = "md", disabled = false, loading = false }: ToggleProps) {
  const config = {
    sm: { track: "w-9 h-5", thumb: "w-4 h-4", spinner: "w-2.5 h-2.5", translate: "translate-x-[18px]" },
    md: { track: "w-11 h-6", thumb: "w-5 h-5", spinner: "w-3 h-3", translate: "translate-x-[22px]" },
  }[size];
  const isDisabled = disabled || loading;

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-busy={loading || undefined}
      disabled={isDisabled}
      onClick={(e) => {
        // 设置行本身常是可点击的 <button>，阻止冒泡避免同一次点击触发两次切换
        e.stopPropagation();
        if (isDisabled) return;
        onChange(!checked);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          if (isDisabled) return;
          onChange(!checked);
        }
      }}
      className="relative inline-flex items-center shrink-0 cursor-pointer active:scale-95 transition-transform duration-200 hover:scale-[1.02] disabled:opacity-60 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-1 rounded-full"
    >
      <div className={`${config.track} rounded-full transition-colors duration-300 ${checked ? "bg-primary" : "bg-surface-container-highest"} relative`}>
        <div className={`absolute inset-[2px] ${config.thumb} bg-white rounded-full shadow-md transition-transform duration-300 flex items-center justify-center ${checked ? config.translate : "translate-x-0"}`}>
          {loading ? (
            <span
              aria-hidden="true"
              className={`${config.spinner} rounded-full border-2 border-primary/25 border-t-primary animate-spin motion-reduce:animate-none`}
            />
          ) : null}
        </div>
      </div>
    </button>
  );
}

export default Toggle;
