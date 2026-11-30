import { monthYear, recentMonths } from '../format';
import { Ico } from '../icons';
import { Sheet } from './Sheet';

/** `allTime`: adds an "All time" row (picked as the value 'all'). `count`: how many recent months to list. */
export function MonthPicker({ value, onPick, onClose, allTime = false, count = 12 }: { value: string; onPick: (m: string) => void; onClose: () => void; allTime?: boolean; count?: number }) {
  const row = (m: string, label: string) => (
    <button key={m} className="row" aria-pressed={m === value} data-autofocus={m === value ? '' : undefined}
      style={{ justifyContent: 'space-between' }} onClick={() => { onPick(m); onClose(); }}>
      <span className="row-title" style={{ color: m === value ? 'var(--gold)' : undefined }}>{label}</span>
      {m === value && <span style={{ color: 'var(--gold)' }}><Ico name="check" size={18} sw={2} /></span>}
    </button>
  );
  return (
    <Sheet title="Month" onClose={onClose}>
      <div role="group" aria-label="Choose month">
        {allTime && row('all', 'All time')}
        {recentMonths(count).map((m) => row(m, monthYear(m)))}
      </div>
    </Sheet>
  );
}
