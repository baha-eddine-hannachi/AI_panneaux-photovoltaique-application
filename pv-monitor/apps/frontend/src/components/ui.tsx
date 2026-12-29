import * as Dialog from "@radix-ui/react-dialog";
import { clsx } from "clsx";
import { AlertCircle, Inbox, X } from "lucide-react";
import { forwardRef, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from "react";
import { TONE_CLASS, type Tone } from "../lib/status";
import { useT } from "../lib/i18n";

type Variant = "primary" | "secondary" | "ghost" | "danger";
const VARIANT: Record<Variant, string> = {
  primary: "bg-accent text-on-accent hover:brightness-110",
  secondary: "bg-muted text-fg border border-border hover:border-border-strong",
  ghost: "text-fg-muted hover:text-fg hover:bg-muted",
  danger: "bg-critical-bg text-critical border border-critical/40 hover:brightness-110",
};
export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md" }>(
  ({ variant = "secondary", size = "md", className, ...p }, ref) => (
    <button
      ref={ref}
      {...p}
      className={clsx(
        "inline-flex items-center justify-center gap-2 rounded-md font-medium transition-[filter,background-color,border-color,color] duration-150 disabled:opacity-50",
        size === "sm" ? "h-8 px-3 text-[13px]" : "h-10 px-4 text-sm",
        VARIANT[variant],
        className,
      )}
    />
  ),
);
Button.displayName = "Button";

export function Card({
  title,
  actions,
  children,
  className,
  bodyClass,
}: {
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClass?: string;
}) {
  return (
    <section className={clsx("rounded-lg border border-border bg-card", className)}>
      {(title || actions) && (
        <header className="flex min-h-11 items-center justify-between gap-3 border-b border-border px-4 py-2">
          {title && <h2 className="text-[13px] font-semibold uppercase tracking-wide text-fg-muted">{title}</h2>}
          {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={clsx("p-4", bodyClass)}>{children}</div>
    </section>
  );
}

export function Badge({
  tone,
  icon: Icon,
  children,
  className,
}: {
  tone: Tone;
  icon?: React.ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={clsx(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-semibold",
        TONE_CLASS[tone],
        className,
      )}
    >
      {Icon && <Icon className="h-3.5 w-3.5" aria-hidden />}
      {children}
    </span>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="flex flex-col gap-1 text-[13px]">
      <span className="font-medium text-fg-muted">{label}</span>
      {children}
      {hint && <span className="text-xs text-fg-muted">{hint}</span>}
    </label>
  );
}
const inputCls = "h-9 rounded-md border border-border bg-bg px-3 text-sm text-fg placeholder:text-fg-muted focus:border-border-strong";
export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(({ className, ...p }, ref) => (
  <input ref={ref} {...p} className={clsx(inputCls, className)} />
));
Input.displayName = "Input";
export function Select({ className, children, ...p }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select {...p} className={clsx(inputCls, "pr-8", className)}>
      {children}
    </select>
  );
}

/** Small segmented control (radio group semantics). */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string }[];
  label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex rounded-md border border-border bg-bg p-0.5">
      {options.map((o) => (
        <button
          key={o.value}
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={clsx("h-7 rounded px-2.5 text-xs font-medium transition-colors", value === o.value ? "bg-muted text-fg" : "text-fg-muted hover:text-fg")}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

export const Skeleton = ({ className }: { className?: string }) => <div className={clsx("skeleton", className)} aria-hidden />;

export function Empty({ text, hint }: { text?: string; hint?: string }) {
  const t = useT();
  return (
    <div className="flex flex-col items-center justify-center gap-2 py-10 text-center text-fg-muted">
      <Inbox className="h-6 w-6" aria-hidden />
      <p className="text-sm">{text ?? t("empty")}</p>
      {hint && <p className="num text-xs">{hint}</p>}
    </div>
  );
}

export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const t = useT();
  return (
    <div role="alert" className="flex items-center justify-between gap-3 rounded-md border border-critical/40 bg-critical-bg px-3 py-2 text-sm text-critical">
      <span className="flex items-center gap-2">
        <AlertCircle className="h-4 w-4" aria-hidden />
        {t("error")} {error instanceof Error ? error.message : ""}
      </span>
      {onRetry && (
        <Button size="sm" variant="ghost" onClick={onRetry}>
          {t("retry")}
        </Button>
      )}
    </div>
  );
}

export function Drawer({
  open,
  onOpenChange,
  title,
  children,
  width = "max-w-2xl",
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  title: ReactNode;
  children: ReactNode;
  width?: string;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/50" />
        <Dialog.Content
          className={clsx("fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l border-border bg-card shadow-2xl focus:outline-none", width)}
          aria-describedby={undefined}
        >
          <header className="flex items-center justify-between gap-3 border-b border-border px-5 py-3">
            <Dialog.Title className="text-base font-semibold">{title}</Dialog.Title>
            <Dialog.Close asChild>
              <Button variant="ghost" size="sm" aria-label="Fermer">
                <X className="h-4 w-4" aria-hidden />
              </Button>
            </Dialog.Close>
          </header>
          <div className="flex-1 overflow-y-auto p-5">{children}</div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function Json({ value }: { value: unknown }) {
  return (
    <pre className="num max-h-80 overflow-auto rounded-md border border-border bg-bg p-3 text-xs leading-relaxed text-fg">{JSON.stringify(value, null, 2)}</pre>
  );
}
