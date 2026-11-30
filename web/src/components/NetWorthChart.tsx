import { useRef, useState } from 'react';
import { chartDay, money } from '../format';

const W = 350;
const H = 112;

type Pt = { date: string; value: number; estimated?: true };
const t = (d: string) => Date.parse(`${d}T12:00:00Z`);

/**
 * Net-worth line. Days are placed by date (not by index), so a sparse series is not stretched. Estimated days
 * (reconstructed from transactions, see the server's lib/history.ts) are drawn dashed and dimmer.
 */
export function NetWorthChart({ series, estimate }: { series: Pt[]; estimate?: { until: string; hasInvestments: boolean } | null }) {
  const [idx, setIdx] = useState<number | null>(null);
  const ref = useRef<SVGSVGElement>(null);
  const pts = series.length === 1 ? [series[0], series[0]] : series;
  if (pts.length === 0) return <div style={{ height: H }} />;

  const vals = pts.map((p) => p.value);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const t0 = t(pts[0].date);
  const span = t(pts[pts.length - 1].date) - t0;
  const xs = (i: number) => (span > 0 ? ((t(pts[i].date) - t0) / span) * W : (i / (pts.length - 1)) * W);
  const flat = max - min < 0.005;
  const ys = (v: number) => (flat ? 56 : 104 - ((v - min) / (max - min)) * 94);
  const last = pts.length - 1;

  // A segment is estimated when either end is; consecutive segments of one kind share a sub-path.
  const paths = { real: '', est: '' };
  let kind: 'real' | 'est' | null = null;
  for (let i = 1; i <= last; i++) {
    const k = pts[i - 1].estimated || pts[i].estimated ? 'est' : 'real';
    const a = `${xs(i - 1).toFixed(1)} ${ys(pts[i - 1].value).toFixed(1)}`;
    const b = `${xs(i).toFixed(1)} ${ys(pts[i].value).toFixed(1)}`;
    paths[k] += k === kind ? ` L${b}` : `${paths[k] ? ' ' : ''}M${a} L${b}`;
    kind = k;
  }

  const scrub = (e: React.PointerEvent) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r || !r.width) return;
    const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * W;
    let best = 0;
    for (let i = 1; i <= last; i++) if (Math.abs(xs(i) - x) < Math.abs(xs(best) - x)) best = i;
    setIdx(best);
  };
  const cur = idx !== null ? pts[idx] : null;
  const label = `Net worth chart, ${chartDay(pts[0].date)} to ${chartDay(pts[last].date)}, from ${money(pts[0].value)} to ${money(pts[last].value)}${estimate ? `. Before ${chartDay(estimate.until)} the history is estimated from transactions` : ''}`;

  return (
    <>
      <div className="chart-wrap" role="img" aria-label={label}>
        {cur && idx !== null && (
          <div className="chart-tip" style={{ left: `clamp(70px, ${(xs(idx) / W) * 100}%, calc(100% - 70px))` }}>
            <span className="muted">{chartDay(cur.date)}{cur.estimated ? ' · est.' : ''}</span>
            <strong className="tnum">{money(cur.value)}</strong>
          </div>
        )}
        <svg
          ref={ref}
          viewBox={`0 0 ${W} ${H}`}
          width="100%"
          style={{ display: 'block', overflow: 'visible', aspectRatio: `${W} / ${H}` }}
          onPointerDown={(e) => { (e.currentTarget as Element).setPointerCapture(e.pointerId); scrub(e); }}
          onPointerMove={(e) => { if (e.buttons || e.pointerType === 'touch' || idx !== null) scrub(e); }}
          onPointerUp={() => setIdx(null)}
          onPointerCancel={() => setIdx(null)}
          onPointerLeave={() => setIdx(null)}
        >
          <path d="M0 111.5 H350" stroke="rgba(201,168,106,0.16)" strokeWidth="1" fill="none" />
          {paths.est && <path d={paths.est} stroke="#C9A86A" strokeOpacity="0.6" strokeWidth="2" strokeDasharray="2 5" fill="none" strokeLinejoin="round" strokeLinecap="round" />}
          {paths.real && <path className="draw" pathLength={1} d={paths.real} stroke="#C9A86A" strokeWidth="2" fill="none" strokeLinejoin="round" strokeLinecap="round" />}
          <circle cx={xs(last)} cy={ys(pts[last].value)} r="4" fill="#0C1411" stroke="#E2C58C" strokeWidth="2" />
          {cur && idx !== null && (
            <>
              <path d={`M${xs(idx)} 0 V${H}`} stroke="rgba(201,168,106,0.4)" strokeWidth="1" />
              <circle cx={xs(idx)} cy={ys(cur.value)} r="4.5" fill="#C9A86A" stroke="#0C1411" strokeWidth="2" />
            </>
          )}
        </svg>
      </div>
      {estimate && (
        <p className="chart-note">
          Dashed line: estimated from your transactions before {chartDay(estimate.until)}.
          {estimate.hasInvestments && ' Investment market moves are not included.'}
        </p>
      )}
    </>
  );
}
