import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export interface HeaderNavItem<T extends string> {
  id: T;
  label: string;
}

interface HeaderNavTabsProps<T extends string> {
  items: Array<HeaderNavItem<T>>;
  value: T;
  onChange: (id: T) => void;
  ariaLabel?: string;
  className?: string;
}

/**
 * 顶栏一级纯文字导航（Underline Text Tabs）。
 *
 * 与次级灰底分段胶囊（显示器切换、局部筛选）彻底区分材质与层级：
 * 无底槽、无外边框，仅用字重/对比度表达选中态，并贴着顶栏底边滑动一条 2px 主题色细线。
 */
export default function HeaderNavTabs<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
  className = "",
}: HeaderNavTabsProps<T>) {
  const navRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);

  const measure = useCallback(() => {
    const index = Math.max(
      0,
      items.findIndex((item) => item.id === value),
    );
    const el = tabRefs.current[index];
    if (!el) return;
    // 细线略内缩于按钮水平 padding，使其精准托在文字下方而非紧贴边缘
    const inset = 10;
    const width = Math.max(16, el.offsetWidth - inset * 2);
    const left = el.offsetLeft + (el.offsetWidth - width) / 2;
    setIndicator({ left, width });
  }, [items, value]);

  useLayoutEffect(() => {
    measure();
  }, [measure]);

  useEffect(() => {
    const el = navRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (items.length < 2) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (index + 1) % items.length;
    else if (event.key === "ArrowLeft") nextIndex = (index - 1 + items.length) % items.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = items.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    onChange(items[nextIndex].id);
    tabRefs.current[nextIndex]?.focus();
  };

  return (
    <nav
      ref={navRef}
      data-components="HeaderNavTabs"
      data-name="header-nav-tabs"
      role="tablist"
      aria-label={ariaLabel}
      className={`relative inline-flex h-full items-stretch gap-1 ${className}`}
    >
      {items.map((item, idx) => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            ref={(el) => {
              tabRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            data-name={`header-nav-${item.id}`}
            onClick={() => onChange(item.id)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={`relative flex items-center px-3 text-[13.5px] leading-none tracking-[-0.01em] whitespace-nowrap select-none transition-colors duration-200 focus-visible:outline-none focus-visible:after:absolute focus-visible:after:inset-x-1 focus-visible:after:inset-y-3 focus-visible:after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-primary/45 ${
              active
                ? "font-semibold text-on-surface"
                : "font-medium text-on-surface-variant/70 hover:text-on-surface"
            }`}
          >
            {item.label}
          </button>
        );
      })}
      {indicator ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-0 h-[2px] rounded-full bg-primary transition-[left,width] duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)] motion-reduce:transition-none"
          style={{ left: `${indicator.left}px`, width: `${indicator.width}px` }}
        />
      ) : null}
    </nav>
  );
}
