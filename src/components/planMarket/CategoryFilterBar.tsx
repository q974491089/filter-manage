import type { PlanCategoryGroup } from "../../lib/planMarket";

interface CategoryFilterBarProps {
  groups: PlanCategoryGroup[];
  selectedParent: string;
  selectedCategory: string;
  onChange: (nextParent: string, nextCategory: string) => void;
  loading?: boolean;
}

const parentBase =
  "h-7 px-2.5 rounded-md text-[12px] leading-none whitespace-nowrap shrink-0 transition-colors duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary";
const parentActive =
  "bg-primary/14 text-primary font-semibold ring-1 ring-inset ring-primary/25";
const parentIdle =
  "font-medium text-on-surface-variant hover:bg-surface-container-high/80 hover:text-on-surface";

const childBase =
  "h-6 px-2.5 rounded-full text-[11px] leading-none whitespace-nowrap shrink-0 transition-colors duration-150 focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary";
const childActive =
  "bg-primary/14 text-primary font-semibold ring-1 ring-inset ring-primary/25";
const childIdle =
  "font-medium text-on-surface-variant/85 bg-surface-container-high/45 hover:bg-surface-container-high hover:text-on-surface";

export default function CategoryFilterBar({
  groups,
  selectedParent,
  selectedCategory,
  onChange,
  loading = false,
}: CategoryFilterBarProps) {
  const activeGroup = groups.find((g) => g.key === selectedParent) ?? null;
  const visibleChildren = activeGroup
    ? activeGroup.children.filter((c) => c.enabled !== false)
    : [];

  return (
    <div
      data-components="CategoryFilterBar"
      data-name="category-filter-bar"
      className="space-y-1.5"
    >
      {/* 一级大类：无边框轻芯片，降低工具栏噪点 */}
      <div
        data-name="category-parent-row"
        role="group"
        aria-label="方案大类筛选"
        className="flex items-center gap-1 overflow-x-auto custom-scrollbar"
      >
        <button
          type="button"
          aria-pressed={selectedParent === ""}
          onClick={() => onChange("", "")}
          className={`${parentBase} ${selectedParent === "" ? parentActive : parentIdle}`}
        >
          全部
        </button>

        {loading && groups.length === 0 ? (
          <>
            <span className="h-7 w-14 rounded-md bg-surface-container-high animate-pulse motion-reduce:animate-none shrink-0" />
            <span className="h-7 w-16 rounded-md bg-surface-container-high animate-pulse motion-reduce:animate-none shrink-0" />
            <span className="h-7 w-14 rounded-md bg-surface-container-high animate-pulse motion-reduce:animate-none shrink-0" />
          </>
        ) : (
          groups.map((group) => {
            const active = selectedParent === group.key;
            return (
              <button
                key={group.key}
                type="button"
                aria-pressed={active}
                onClick={() => onChange(group.key, "")}
                className={`${parentBase} ${active ? parentActive : parentIdle}`}
              >
                {group.name}
              </button>
            );
          })
        )}
      </div>

      {/* 二级子分类：选中某一级大类时展开，弱化视觉权重以区分层级 */}
      {activeGroup && visibleChildren.length > 0 ? (
        <div
          data-name="category-child-row"
          role="group"
          aria-label={`${activeGroup.name}子分类筛选`}
          className="flex items-center gap-1.5 overflow-x-auto custom-scrollbar"
        >
          <button
            type="button"
            aria-pressed={selectedCategory === ""}
            onClick={() => onChange(activeGroup.key, "")}
            className={`${childBase} ${selectedCategory === "" ? childActive : childIdle}`}
          >
            全部{activeGroup.name}
          </button>
          {visibleChildren.map((child) => {
            const active = selectedCategory === child.key;
            return (
              <button
                key={child.key}
                type="button"
                aria-pressed={active}
                onClick={() => onChange(activeGroup.key, child.key)}
                className={`${childBase} ${active ? childActive : childIdle}`}
              >
                {child.name}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
