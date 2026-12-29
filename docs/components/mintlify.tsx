// The Mintlify components these pages use, drawn to look as Mintlify's mint theme draws them.
import type { ReactNode } from 'react';
import { Children, isValidElement } from 'react';

export function Frame({ children, caption }: { children: ReactNode; caption?: string }) {
  return (
    <div className="oc-frame not-prose">
      <div className="oc-frame-inner">{children}</div>
      {caption ? <div className="oc-frame-caption">{caption}</div> : null}
    </div>
  );
}

function Callout({ kind, children }: { kind: 'note' | 'warning' | 'info' | 'tip' | 'check'; children: ReactNode }) {
  return (
    <div className={`oc-callout oc-callout-${kind}`} data-callout-type={kind}>
      <div className="oc-callout-icon">{icons[kind]}</div>
      <div className="oc-callout-body">{children}</div>
    </div>
  );
}
export const Note = (p: { children: ReactNode }) => <Callout kind="note" {...p} />;
export const Warning = (p: { children: ReactNode }) => <Callout kind="warning" {...p} />;
export const Info = (p: { children: ReactNode }) => <Callout kind="info" {...p} />;
export const Tip = (p: { children: ReactNode }) => <Callout kind="tip" {...p} />;
export const Check = (p: { children: ReactNode }) => <Callout kind="check" {...p} />;

export function Steps({ children }: { children: ReactNode }) {
  let n = 0;
  return (
    <div className="oc-steps">
      {Children.map(children, (child) =>
        isValidElement<StepProps>(child) ? <Step {...child.props} stepNumber={++n} /> : child,
      )}
    </div>
  );
}

type StepProps = { title?: ReactNode; children?: ReactNode; stepNumber?: number };
export function Step({ title, children, stepNumber }: StepProps) {
  return (
    <div className="oc-step">
      <div className="oc-step-rail">
        <div className="oc-step-number">{stepNumber}</div>
      </div>
      <div className="oc-step-content">
        {title ? <p className="oc-step-title">{title}</p> : null}
        <div className="oc-step-body">{children}</div>
      </div>
    </div>
  );
}

type ParamFieldProps = {
  body?: string; query?: string; path?: string; header?: string;
  type?: string; required?: boolean; optional?: boolean; default?: string; children?: ReactNode;
};
export function ParamField({ body, query, path, header, type, required, optional, default: def, children }: ParamFieldProps) {
  const name = body ?? query ?? path ?? header;
  return (
    <div className="oc-field">
      <div className="oc-field-head not-prose">
        <span className="oc-field-name">{name}</span>
        {type ? <span className="oc-field-pill">{type}</span> : null}
        {def ? <span className="oc-field-pill">default: {def}</span> : null}
        {required ? <span className="oc-field-pill oc-field-required">required</span> : null}
        {optional && !required ? null : null}
      </div>
      {children ? <div className="oc-field-body">{children}</div> : null}
    </div>
  );
}

export function Expandable({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <details className="oc-expandable">
      <summary>Show {title ?? 'properties'}</summary>
      <div className="oc-expandable-body">{children}</div>
    </details>
  );
}

const svg = (d: ReactNode) => (
  <svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{d}</svg>
);
const icons = {
  note: svg(<><circle cx="10" cy="10" r="7.25" /><path d="M10 9v4.5M10 6.5v.01" /></>),
  info: svg(<><circle cx="10" cy="10" r="7.25" /><path d="M10 9v4.5M10 6.5v.01" /></>),
  warning: svg(<><path d="M10 3.5 2.75 16h14.5L10 3.5Z" /><path d="M10 8.5v3.5M10 14v.01" /></>),
  tip: svg(<><path d="M7.5 14.5h5M8 17h4M10 3a5 5 0 0 0-3 9v1.5h6V12a5 5 0 0 0-3-9Z" /></>),
  check: svg(<><circle cx="10" cy="10" r="7.25" /><path d="m7 10 2 2 4-4" /></>),
};
