import type { ReactNode } from 'react';
import { FieldBox } from './FieldBox';
import { FIELD_ERROR } from './formStyles';

/**
 * A labelled FieldBox with its validation line underneath (rendered only while `error` is set), and
 * an optional quiet `hint` line (e.g. a value stored before a limit, which is kept until edited).
 */
export function FormField({ label, error, errorTestId, hint, hintTestId, className, children }: {
  label: string;
  error?: string;
  errorTestId?: string;
  hint?: string;
  hintTestId?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={className}>
      <FieldBox label={label}>{children}</FieldBox>
      {hint && <p data-testid={hintTestId} className="mt-1 text-[11px] text-fg-2">{hint}</p>}
      {error && <p data-testid={errorTestId} className={FIELD_ERROR}>{error}</p>}
    </div>
  );
}
