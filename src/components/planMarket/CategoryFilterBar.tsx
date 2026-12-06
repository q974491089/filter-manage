import type { PlanCategoryGroup } from "../../lib/planMarket";

interface CategoryFilterBarProps {
  groups: PlanCategoryGroup[];
  selectedParent: string;
  selectedCategory: string;
  onChange: (nextParent: string, nextCategory: string) => void;
  loading?: boolean;
}

const pillBase =
  "h-7 px-3 rounded-full border font-label-md text-label-md whitespace-nowrap shrink-0 transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary";
const pillActive = "bg-primary/15 text-primary border-primary/45";
const pillIdle =
  "bg-surface-container text-on-surface-variant border-outline-variant/25 hover:bg-surface-container-high hover:text-on-surface";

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
      className="space-y-xs"
    >
      {/* 一级大类 */}
      <div
        data-name="category-parent-row"
        role="group"
        aria-label="方案大类筛选"
        className="flex items-center gap-xs overflow-x-auto custom-scrollbar pb-0.5"
      >
        <button
          type="button"
          aria-pressed={selectedParent === ""}
          onClick={() => onChange("", "")}
          className={`${pillBase} ${selectedParent === "" ? pillActive : pillIdle}`}
        >
          全部
        </button>

        {loading && groups.length === 0 ? (
          <>
            <span className="h-7 w-14 rounded-full bg-surface-container-high animate-pulse motion-reduce:animate-none shrink-0" />
            <span className="h-7 w-16 rounded-full bg-surface-container-high animate-pulse motion-reduce:animate-none shrink-0" />
            <span className="h-7 w-14 rounded-full bg-surface-container-high animate-pulse motion-reduce:animate-none shrink-0" />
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
                className={`${pillBase} ${active ? pillActive : pillIdle}`}
              >
                {group.name}
              </button>
            );
          })
        )}
      </div>

      {/* 二级子分类：选中某一级大类时展开 */}
      {activeGroup && visibleChildren.length > 0 ? (
        <div
          data-name="category-child-row"
          role="group"
          aria-label={`${activeGroup.name}子分类筛选`}
          className="flex items-center gap-xs overflow-x-auto custom-scrollbar pb-0.5 pl-1"
        >
          <button
            type="button"
            aria-pressed={selectedCategory === ""}
            onClick={() => onChange(activeGroup.key, "")}
            className={`${pillBase} h-6 text-[11px] ${
              selectedCategory === "" ? pillActive : pillIdle
            }`}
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
                className={`${pillBase} h-6 text-[11px] ${active ? pillActive : pillIdle}`}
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
