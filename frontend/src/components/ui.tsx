import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from "react";

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "ghost" | "danger";
};

export function Button({
  variant = "primary",
  className = "",
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      className={`ui-button ui-button--${variant} ${className}`}
      {...props}
    />
  );
}

export function Card({
  className = "",
  ...props
}: HTMLAttributes<HTMLElement>) {
  return <section className={`ui-card ${className}`} {...props} />;
}

type BadgeProps = HTMLAttributes<HTMLSpanElement> & {
  tone?: "neutral" | "success" | "warning";
};

export function Badge({
  tone = "neutral",
  className = "",
  ...props
}: BadgeProps) {
  return (
    <span className={`ui-badge ui-badge--${tone} ${className}`} {...props} />
  );
}

type NoticeProps = HTMLAttributes<HTMLDivElement> & {
  tone?: "error" | "info" | "success";
};

export function Notice({
  tone = "info",
  className = "",
  ...props
}: NoticeProps) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={`ui-notice ui-notice--${tone} ${className}`}
      {...props}
    />
  );
}

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="ui-empty-state">
      <h2>{title}</h2>
      {children && (
        <div className="ui-empty-state__description">{children}</div>
      )}
      {action && <div className="ui-empty-state__action">{action}</div>}
    </div>
  );
}

/** Page title above the columns, as in the notebook design: an optional
 * course label and status badge, the title, and a short description. */
export function PageHeading({
  eyebrow,
  badge,
  title,
  children,
}: {
  eyebrow?: ReactNode;
  badge?: ReactNode;
  title: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="page-heading">
      {(eyebrow || badge) && (
        <div className="page-heading__top">
          {eyebrow && <div className="eyebrow">{eyebrow}</div>}
          {badge}
        </div>
      )}
      <h1>{title}</h1>
      {children && <div className="page-heading__text">{children}</div>}
    </header>
  );
}
