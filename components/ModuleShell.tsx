"use client";

import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { DotsThree, X } from "@phosphor-icons/react";

/**
 * What every module shares: the panel, the hover buttons and the popover menu.
 * The look is each module's own: `skin` names the block in
 * `modules/skins/<skin>.css` that draws it, and that block sets the `--ui-*`
 * colors the shared buttons and menus use.
 */
export function ModuleShell({
  skin,
  actions,
  onRemove,
  children,
}: {
  skin: string;
  actions?: ReactNode;
  onRemove: () => void;
  children: ReactNode;
}) {
  return (
    <div className={`panel shell ${skin} group h-full w-full cursor-move`}>
      {children}
      <div className="shell-actions no-drag" onMouseDown={(e) => e.stopPropagation()}>
        {actions}
        <ActionButton title="Remove module" onClick={onRemove}>
          <X size={15} />
        </ActionButton>
      </div>
    </div>
  );
}

export function ActionButton({
  title,
  onClick,
  children,
}: {
  title: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {children}
    </button>
  );
}

/** The "⋯" button and its popover. Closes on any click outside. */
export function CardMenu({
  title,
  width = 200,
  children,
}: {
  title: string;
  width?: number;
  children: (close: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onClick);
    return () => window.removeEventListener("mousedown", onClick);
  }, [open]);

  return (
    <div ref={ref} className="relative no-drag">
      <ActionButton title={title} onClick={() => setOpen((o) => !o)}>
        <DotsThree size={18} weight="bold" />
      </ActionButton>
      {open && (
        <div
          className="shell-menu"
          style={{ width }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => e.stopPropagation()}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </div>
  );
}

export function MenuCheck({
  label,
  hint,
  checked,
  onChange,
  type = "checkbox",
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  type?: "checkbox" | "radio";
}) {
  return (
    <label className="shell-check">
      <input type={type} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>{label}</span>
      {hint && <small>{hint}</small>}
    </label>
  );
}

/** Account picker shared by the Google modules. */
export function AccountChecks({
  configured,
  selected,
  onChange,
}: {
  configured: string[];
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  return (
    <>
      <h4>Accounts</h4>
      {configured.length === 0 && <p>None configured</p>}
      {configured.map((label) => (
        <MenuCheck
          key={label}
          label={label}
          checked={selected.includes(label)}
          onChange={(on) => onChange(on ? [...selected, label] : selected.filter((l) => l !== label))}
        />
      ))}
    </>
  );
}

/** Last row of an endless list: seeing it loads the next page. */
export function LoadMore({ ref, loading }: { ref: RefObject<HTMLDivElement | null>; loading: boolean }) {
  return (
    <div ref={ref} className="shell-more">
      {loading ? "loading more" : ""}
    </div>
  );
}
