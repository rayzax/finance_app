import { useEffect, useState } from 'react';
import { Ico } from '../icons';
import { checkPolicy, loadBlocklist, MIN_LENGTH, type PolicyContext } from '../passwordPolicy';

/** Live policy state for a password field. The common-password list loads lazily; until then that row stays neutral. */
export function usePasswordPolicy(pw: string, ctx: PolicyContext) {
  const [list, setList] = useState<ReadonlySet<string> | null>(null);
  useEffect(() => { let on = true; void loadBlocklist().then((l) => { if (on) setList(l); }).catch(() => undefined); return () => { on = false; }; }, []);
  return { result: checkPolicy(pw, ctx, list), listReady: list !== null };
}

const EXTRA = new Set(['context', 'repeated', 'sequence', 'same_as_current']);

/** The six-row checklist (length, upper, lower, digit, symbol, not common) plus any other rule that currently fails. */
export function PasswordChecklist({ pw, ctx }: { pw: string; ctx: PolicyContext }) {
  const { result } = usePasswordPolicy(pw, ctx);
  const c = result.checks;
  const rows: [string, boolean][] = [
    [`${MIN_LENGTH}+ characters`, c.length],
    ['Uppercase letter', c.upper],
    ['Lowercase letter', c.lower],
    ['A digit', c.digit],
    ['A symbol', c.symbol],
    ['Not a common password', c.notCommon],
  ];
  const extras = pw ? result.failures.filter((f) => EXTRA.has(f.code)) : [];
  return (
    <div className="stack" style={{ gap: 8 }}>
      <ul className="checklist" aria-label="Password requirements">
        {rows.map(([label, ok]) => {
          const done = Boolean(pw) && ok;
          return (
            <li key={label} data-ok={done}>
              <span className="ck" aria-hidden="true">{done && <Ico name="check" size={12} sw={2.6} />}</span>
              <span>{label}<span className="sr-only">{done ? ' (met)' : ' (not met)'}</span></span>
            </li>
          );
        })}
      </ul>
      <div aria-live="polite">
        {extras.map((f) => <p key={f.code} style={{ color: 'var(--over-text)', fontSize: 13 }}>{f.message}</p>)}
      </div>
    </div>
  );
}
