/**
 * Illustrative charts for the homepage: what each kind of analysis returns. The data is
 * made up (deterministic), only to show the shape of a result.
 */
import React from "react";

const W = 320;
const H = 170;
const PAD = { l: 34, r: 12, t: 14, b: 28 };
const X0 = PAD.l;
const X1 = W - PAD.r;
const Y0 = H - PAD.b;
const Y1 = PAD.t;

const sx = (v: number, min: number, max: number) => X0 + ((v - min) / (max - min)) * (X1 - X0);
const sy = (v: number, min: number, max: number) => Y0 - ((v - min) / (max - min)) * (Y0 - Y1);
const path = (pts: [number, number][]) => pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join("");

function Axes({ x, y }: { x: string; y: string }) {
  return (
    <g>
      <line x1={X0} y1={Y0} x2={X1} y2={Y0} stroke="#374151" />
      <line x1={X0} y1={Y0} x2={X0} y2={Y1} stroke="#374151" />
      <text x={(X0 + X1) / 2} y={H - 6} textAnchor="middle" fontSize="9" fill="#9ca3af">{x}</text>
      <text x={10} y={(Y0 + Y1) / 2} textAnchor="middle" fontSize="9" fill="#9ca3af" transform={`rotate(-90 10 ${(Y0 + Y1) / 2})`}>{y}</text>
    </g>
  );
}

function Grid({ rows = 4 }: { rows?: number }) {
  return (
    <g>
      {Array.from({ length: rows }, (_, i) => {
        const y = Y1 + ((Y0 - Y1) * i) / rows;
        return <line key={i} x1={X0} x2={X1} y1={y} y2={y} stroke="#1f2937" strokeDasharray="2 3" />;
      })}
    </g>
  );
}

/** GC-MS: a chromatogram with labelled peaks. */
export function ChromatogramMock() {
  const peaks = [
    { rt: 3.2, h: 0.35, w: 0.09 },
    { rt: 4.6, h: 0.92, w: 0.1, name: "Limonene" },
    { rt: 5.5, h: 0.28, w: 0.08 },
    { rt: 6.8, h: 0.66, w: 0.11, name: "Linalool" },
    { rt: 8.1, h: 0.2, w: 0.09 },
    { rt: 9.4, h: 0.78, w: 0.12, name: "Caryophyllene" },
    { rt: 11.0, h: 0.32, w: 0.1 },
    { rt: 12.3, h: 0.14, w: 0.1 },
  ];
  const signal = (t: number) =>
    0.03 + 0.008 * Math.sin(t * 7.3) + peaks.reduce((s, p) => s + p.h * Math.exp(-((t - p.rt) ** 2) / (2 * p.w ** 2)), 0);
  const pts: [number, number][] = [];
  for (let t = 2; t <= 13; t += 0.025) pts.push([sx(t, 2, 13), sy(signal(t), 0, 1.05)]);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label="Example chromatogram with three labelled peaks">
      <Grid />
      <Axes x="Retention time (min)" y="Intensity" />
      <path d={`${path(pts)}L${X1},${Y0}L${X0},${Y0}Z`} fill="#38bdf8" fillOpacity="0.12" />
      <path d={path(pts)} fill="none" stroke="#38bdf8" strokeWidth="1.4" />
      {peaks.filter((p) => p.name).map((p) => {
        const x = sx(p.rt, 2, 13);
        const y = sy(signal(p.rt), 0, 1.05);
        return (
          <g key={p.name}>
            <circle cx={x} cy={y} r="2.4" fill="#e0f2fe" />
            <text x={x} y={y - 6} textAnchor="middle" fontSize="8.5" fill="#e0f2fe">{p.name}</text>
          </g>
        );
      })}
      {[2, 5, 8, 11].map((t) => (
        <text key={t} x={sx(t, 2, 13)} y={Y0 + 10} textAnchor="middle" fontSize="8" fill="#6b7280">{t}</text>
      ))}
    </svg>
  );
}

/** LD50: a dose–response curve with the LD50 marked. */
export function DoseResponseMock() {
  const ld50 = Math.log10(120);
  const slope = 3.2;
  const p = (logd: number) => 1 / (1 + Math.exp(-slope * (logd - ld50)));
  const min = 0.6;
  const max = 3.4;
  const curve: [number, number][] = [];
  for (let d = min; d <= max; d += 0.02) curve.push([sx(d, min, max), sy(p(d), 0, 1)]);
  const observed = [0.9, 1.3, 1.7, 2.0, 2.2, 2.45, 2.8, 3.2].map((d, i) => {
    const jitter = [0.02, -0.03, 0.05, -0.04, 0.06, -0.05, 0.03, -0.01][i];
    return [sx(d, min, max), sy(Math.min(1, Math.max(0, p(d) + jitter)), 0, 1)] as [number, number];
  });
  const lx = sx(ld50, min, max);
  const ly = sy(0.5, 0, 1);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label="Example dose-response curve with the LD50 marked">
      <Grid />
      <Axes x="Dose (mg/kg, log scale)" y="Mortality" />
      <line x1={X0} x2={lx} y1={ly} y2={ly} stroke="#f59e0b" strokeDasharray="3 3" strokeOpacity="0.7" />
      <line x1={lx} x2={lx} y1={ly} y2={Y0} stroke="#f59e0b" strokeDasharray="3 3" strokeOpacity="0.7" />
      <path d={path(curve)} fill="none" stroke="#f59e0b" strokeWidth="1.6" />
      {observed.map(([x, y], i) => <circle key={i} cx={x} cy={y} r="2.6" fill="#fde68a" fillOpacity="0.9" />)}
      <circle cx={lx} cy={ly} r="3.4" fill="#f59e0b" />
      <text x={lx + 6} y={ly - 6} fontSize="9" fill="#fde68a">LD50 ≈ 120 mg/kg</text>
      {[10, 100, 1000].map((d) => (
        <text key={d} x={sx(Math.log10(d), min, max)} y={Y0 + 10} textAnchor="middle" fontSize="8" fill="#6b7280">{d}</text>
      ))}
      {[0, 50, 100].map((v) => (
        <text key={v} x={X0 - 4} y={sy(v / 100, 0, 1) + 3} textAnchor="end" fontSize="8" fill="#6b7280">{v}%</text>
      ))}
    </svg>
  );
}

/** Forecast: history, then a forecast with an uncertainty band. */
export function ForecastMock() {
  const n = 48;
  const split = 34;
  const value = (i: number) => 40 + i * 0.6 + 8 * Math.sin(i / 3.2) + 2.2 * Math.sin(i * 1.7);
  const min = 20;
  const max = 95;
  const history: [number, number][] = [];
  for (let i = 0; i <= split; i++) history.push([sx(i, 0, n), sy(value(i), min, max)]);
  const forecast: [number, number][] = [];
  const upper: [number, number][] = [];
  const lower: [number, number][] = [];
  const trend = (i: number) => 40 + i * 0.6 + 8 * Math.sin(i / 3.2);
  const offset = value(split) - trend(split); // start the forecast at the last observed point
  for (let i = split; i <= n; i++) {
    const mean = trend(i) + offset * Math.exp(-(i - split) / 3);
    const spread = 2 + (i - split) * 0.9;
    forecast.push([sx(i, 0, n), sy(mean, min, max)]);
    upper.push([sx(i, 0, n), sy(mean + spread, min, max)]);
    lower.push([sx(i, 0, n), sy(mean - spread, min, max)]);
  }
  const band = `${path(upper)}${lower.reverse().map(([x, y]) => `L${x.toFixed(1)},${y.toFixed(1)}`).join("")}Z`;
  const xs = sx(split, 0, n);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label="Example forecast with an uncertainty band">
      <Grid />
      <Axes x="Time" y="Demand" />
      <path d={band} fill="#34d399" fillOpacity="0.15" />
      <path d={path(history)} fill="none" stroke="#a7f3d0" strokeWidth="1.4" />
      <path d={path(forecast)} fill="none" stroke="#34d399" strokeWidth="1.6" strokeDasharray="4 3" />
      <line x1={xs} x2={xs} y1={Y1} y2={Y0} stroke="#4b5563" strokeDasharray="2 3" />
      <text x={xs - 4} y={Y1 + 8} textAnchor="end" fontSize="8.5" fill="#9ca3af">history</text>
      <text x={xs + 4} y={Y1 + 8} fontSize="8.5" fill="#6ee7b7">forecast · 95% band</text>
    </svg>
  );
}

/** explain-tx: a transaction turned into a sentence and a money flow (example names). */
export function TxExplainMock() {
  const node = (x: number, label: string, sub: string, color: string) => (
    <g>
      <rect x={x} y={78} width={88} height={40} rx={8} fill="#111827" stroke={color} />
      <text x={x + 44} y={95} textAnchor="middle" fontSize="9" fill="#e5e7eb">{label}</text>
      <text x={x + 44} y={108} textAnchor="middle" fontSize="7.5" fill="#9ca3af">{sub}</text>
    </g>
  );
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label="Example: a transaction explained as a sentence and a transfer">
      <text x={12} y={24} fontSize="8.5" fill="#6b7280" fontFamily="monospace">0x4779…7616 · Base Sepolia</text>
      <text x={12} y={44} fontSize="10.5" fill="#f3f4f6">concierge.invoka.eth swapped</text>
      <text x={12} y={59} fontSize="10.5" fill="#f3f4f6">0.00012 ETH for <tspan fill="#60a5fa">0.5 USDC</tspan> on Uniswap</text>
      {node(12, "concierge.invoka.eth", "buyer agent", "#3b82f6")}
      {node(220, "Uniswap pool", "0.3% fee", "#6b7280")}
      <path d="M100,91 L220,91" stroke="#60a5fa" strokeWidth="1.4" markerEnd="url(#tx-arrow)" />
      <path d="M220,106 L100,106" stroke="#34d399" strokeWidth="1.4" markerEnd="url(#tx-arrow-g)" />
      <text x={160} y={86} textAnchor="middle" fontSize="8" fill="#93c5fd">0.00012 ETH</text>
      <text x={160} y={118} textAnchor="middle" fontSize="8" fill="#6ee7b7">0.5 USDC</text>
      <text x={12} y={148} fontSize="8.5" fill="#9ca3af">✓ success · fee 0.0000015 ETH · 2 transfers</text>
      <defs>
        <marker id="tx-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0,0 L8,4 L0,8 Z" fill="#60a5fa" />
        </marker>
        <marker id="tx-arrow-g" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
          <path d="M0,0 L8,4 L0,8 Z" fill="#34d399" />
        </marker>
      </defs>
    </svg>
  );
}

export const CATEGORY_CHART: Record<string, () => React.ReactElement> = {
  "lab-gcms": ChromatogramMock,
  "lab-ld50": DoseResponseMock,
  "onchain-tx": TxExplainMock,
  forecast: ForecastMock,
};
