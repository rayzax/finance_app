/** Neutral avatar for a custom category: the initial on a gold tile whose strength is derived from the key, so it is stable. */
const TINTS = [0.1, 0.15, 0.2, 0.26];

export function categoryTint(key: string): number {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return TINTS[h % TINTS.length];
}

export function CategoryAvatar({ catKey, label }: { catKey: string; label: string }) {
  return (
    <span aria-hidden="true" className="row-icon" style={{ background: `rgba(201,168,106,${categoryTint(catKey)})` }}>
      {label.trim().charAt(0).toUpperCase() || '?'}
    </span>
  );
}
