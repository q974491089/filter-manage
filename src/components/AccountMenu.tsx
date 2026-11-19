import { useEffect, useRef, useState } from "react";
import type { AuthSession } from "../lib/auth";
import { Icon } from "./Icon";

interface AccountMenuProps {
  session: AuthSession | null;
  loginEnabled: boolean;
  cloudSyncEnabled: boolean;
  authPending: boolean;
  onOpenLogin: () => void;
  onOpenMyInfo: () => void;
  onOpenCloudSync: () => void;
  onOpenSettings: () => void;
  onLogout: () => void;
}

const menuItemClass = "flex w-full items-center gap-sm px-md py-sm text-left text-body-md text-on-surface hover:bg-surface-container-high disabled:opacity-40 focus-visible:bg-surface-container-high focus-visible:outline-none";

/** One account/settings entry remains available even when login is gated off. */
export default function AccountMenu({ session, loginEnabled, cloudSyncEnabled, authPending, onOpenLogin, onOpenMyInfo, onOpenCloudSync, onOpenSettings, onLogout }: AccountMenuProps) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const displayName = session?.account.displayName?.trim() || session?.account.email || "已登录";
  const close = () => { setOpen(false); buttonRef.current?.focus(); };
  const choose = (action: () => void) => { close(); action(); };
  useEffect(() => { if (open) menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus(); }, [open]);
  useEffect(() => { setOpen(false); }, [session?.account.id, session?.apiEnv, loginEnabled, cloudSyncEnabled]);

  return (
    <div data-component="AccountMenu" data-name="account-menu" className="relative" onKeyDown={(event) => {
      if (event.key === "Escape") { event.preventDefault(); close(); return; }
      if (!open || !["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
      const index = items.findIndex((item) => item === document.activeElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus();
    }}>
      <button
        ref={buttonRef}
        data-name="account-button"
        aria-label="账号和设置菜单"
        aria-haspopup="menu"
        aria-expanded={open}
        title={session ? `已登录：${displayName}` : "账号和设置"}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => { if (!open && ["ArrowDown", "ArrowUp"].includes(event.key)) { event.preventDefault(); setOpen(true); } }}
        className={`flex h-8 w-8 items-center justify-center rounded-full transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary ${session ? "bg-primary/10 text-primary hover:bg-primary/20" : "bg-surface-variant/60 text-on-surface-variant hover:bg-surface-variant hover:text-on-surface"}`}
      >
        {session ? <span className="text-label-md font-medium">{displayName.charAt(0).toUpperCase()}</span> : <Icon name="person" className="text-[20px]" />}
      </button>
      {open ? (
        <>
          <div aria-hidden="true" className="fixed inset-0 z-base" onClick={close} />
          <div ref={menuRef} role="menu" aria-label="账号和设置" className="absolute right-0 top-full z-dropdown mt-sm w-60 overflow-hidden rounded-xl border border-outline-variant/25 bg-surface-container">
            {session ? <div className="border-b border-outline-variant/20 px-md py-sm"><p className="truncate text-title-sm text-on-surface">{displayName}</p><p className="mt-xs truncate text-body-sm text-on-surface-variant">{session.account.email}</p></div> : null}
            <div className="py-xs">
              {loginEnabled && !session ? <button role="menuitem" disabled={authPending} className={menuItemClass} onClick={() => choose(onOpenLogin)}><Icon name="person" className="text-[18px] text-on-surface-variant" />登录 / 注册</button> : null}
              {session ? <button role="menuitem" className={menuItemClass} onClick={() => choose(onOpenMyInfo)}><Icon name="person" className="text-[18px] text-on-surface-variant" />我的信息</button> : null}
              {cloudSyncEnabled ? <button role="menuitem" disabled={authPending} className={menuItemClass} onClick={() => choose(onOpenCloudSync)}><Icon name="cloud" className="text-[18px] text-on-surface-variant" />云端备份</button> : null}
              <button data-name="settings-button" role="menuitem" className={menuItemClass} onClick={() => choose(onOpenSettings)}><Icon name="settings" className="text-[18px] text-on-surface-variant" />设置</button>
              {session ? <button role="menuitem" disabled={authPending} className={menuItemClass} onClick={() => choose(onLogout)}><Icon name="logout" className="text-[18px] text-on-surface-variant" />退出登录</button> : null}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
