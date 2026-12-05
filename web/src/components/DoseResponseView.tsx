"use client";

import React, { useMemo, useState } from "react";
import type { Data, Layout } from "plotly.js";
import { PlotlyChart } from "./PlotlyChart";
import type {
  DoseResponseApiResponse,
  DoseResponseModel,
  DoseResponseSample,
  EffectiveDose,
} from "@/types/doseresponse";

const CHART_CONFIG = { displaylogo: false, responsive: true } as const;
const SERIES = ["#2563eb", "#db2777", "#16a34a", "#d97706", "#7c3aed", "#0891b2"];

/** Four significant figures, without exponent noise for ordinary lab values. */
function num(value: number | null | undefined, digits = 4): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  if (value !== 0 && (Math.abs(value) < 1e-3 || Math.abs(value) >= 1e6)) return value.toExponential(2);
  return String(Number(value.toPrecision(digits)));
}

function withUnit(value: number | null | undefined, unit: string | null): string {
  const text = num(value);
  return text === "—" || !unit ? text : `${text} ${unit}`;
}

/** The name a reader expects: LD50 for a dose, LC50 for a concentration. */
function effectName(unit: string | null, level: number): string {
  const concentration = unit ? /\/\s*(l|ml|m3|m³)$|^ppm$|^ppb$|mol\/l|^m$|^mm$|^µm$|^um$|^nm$/i.test(unit) : false;
  return `${concentration ? "LC" : "LD"}${Math.round(level * 100)}`;
}

function csvCell(value: string | number | null | undefined): string {
  const text = value === null || value === undefined ? "" : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

function Chip({ label, value, tone = "plain" }: { label: string; value: React.ReactNode; tone?: "plain" | "warn" | "good" }) {
  const colour = tone === "warn" ? "text-amber-300" : tone === "good" ? "text-emerald-300" : "text-gray-100";
  return (
    <div className="rounded-lg border border-gray-800 bg-gray-950/50 px-3 py-2">
      <div className="text-[11px] uppercase tracking-wide text-gray-500">{label}</div>
      <div className={`text-sm font-semibold ${colour}`}>{value}</div>
    </div>
  );
}

/** The fitted curve with the observed points and the 50% marker. */
function CurveChart({ sample, model }: { sample: DoseResponseSample; model: DoseResponseModel }) {
  const { data, layout } = useMemo(() => {
    const treated = sample.observed.filter((o) => !o.control);
    const estimate = model.effective_doses.find((ed) => Math.abs(ed.level - 0.5) < 1e-9);
    const traces: Data[] = [
      {
        x: sample.curve.dose,
        y: sample.curve.proportion.map((p) => p * 100),
        type: "scatter",
        mode: "lines",
        name: `${model.link} fit`,
        line: { color: "#2563eb", width: 2 },
        hovertemplate: "%{x:.4g} → %{y:.1f}%<extra></extra>",
      },
      {
        x: treated.map((o) => o.dose),
        y: treated.map((o) => o.proportion * 100),
        type: "scatter",
        mode: "markers",
        name: "observed",
        marker: { color: "#111827", size: 9, line: { color: "#2563eb", width: 2 } },
        // Binomial standard error of each group proportion.
        error_y: {
          type: "data",
          array: treated.map((o) => 100 * Math.sqrt((o.proportion * (1 - o.proportion)) / o.total)),
          color: "#6b7280",
          thickness: 1,
          width: 4,
        },
        customdata: treated.map((o) => [o.affected, o.total] as [number, number]),
        hovertemplate: "%{x:.4g}: %{customdata[0]}/%{customdata[1]} (%{y:.1f}%)<extra></extra>",
      },
    ];
    const shapes: NonNullable<Partial<Layout>["shapes"]> = [];
    if (estimate?.dose) {
      shapes.push(
        { type: "line", x0: estimate.dose, x1: estimate.dose, y0: 0, y1: 50, xref: "x", yref: "y",
          line: { color: "#dc2626", width: 1.5, dash: "dash" } },
        { type: "line", x0: sample.curve.dose[0], x1: estimate.dose, y0: 50, y1: 50, xref: "x", yref: "y",
          line: { color: "#dc2626", width: 1.5, dash: "dash" } },
      );
      if (estimate.lower && estimate.upper) {
        shapes.push({
          type: "rect", x0: estimate.lower, x1: estimate.upper, y0: 0, y1: 100, xref: "x", yref: "y",
          fillcolor: "rgba(220,38,38,0.08)", line: { width: 0 }, layer: "below",
        });
      }
      traces.push({
        x: [estimate.dose], y: [50], type: "scatter", mode: "markers",
        name: effectName(sample.unit, 0.5),
        marker: { color: "#dc2626", size: 12, symbol: "diamond" },
        hovertemplate: `${effectName(sample.unit, 0.5)} %{x:.4g}<extra></extra>`,
      });
    }
    const layout: Partial<Layout> = {
      shapes,
      xaxis: {
        title: { text: sample.unit ? `Dose (${sample.unit}, log scale)` : "Dose (log scale)" },
        type: "log", showgrid: true, gridcolor: "#eef1f4", zeroline: false,
        linecolor: "#9ca3af", ticks: "outside",
      },
      yaxis: {
        title: { text: "Responding (%)" }, range: [-4, 104], showgrid: true,
        gridcolor: "#eef1f4", zeroline: false, linecolor: "#9ca3af", ticks: "outside",
        tickvals: [0, 25, 50, 75, 100],
      },
      showlegend: true,
      legend: { orientation: "h", y: -0.22, font: { size: 11 } },
      paper_bgcolor: "white", plot_bgcolor: "white",
      margin: { l: 60, r: 20, t: 20, b: 70 },
      hovermode: "closest",
      uirevision: sample.label,
    };
    return { data: traces, layout };
  }, [sample, model]);
  return <PlotlyChart data={data} layout={layout} config={CHART_CONFIG} className="w-full h-[380px]" />;
}

/** All samples on one axis, for comparing potencies. */
function OverlayChart({ samples }: { samples: DoseResponseSample[] }) {
  const { data, layout } = useMemo(() => {
    const traces: Data[] = [];
    samples.forEach((sample, i) => {
      const colour = SERIES[i % SERIES.length];
      traces.push({
        x: sample.curve.dose, y: sample.curve.proportion.map((p) => p * 100),
        type: "scatter", mode: "lines", name: sample.label,
        line: { color: colour, width: 2 },
        hovertemplate: `${sample.label}: %{x:.4g} → %{y:.1f}%<extra></extra>`,
      });
      const treated = sample.observed.filter((o) => !o.control);
      traces.push({
        x: treated.map((o) => o.dose), y: treated.map((o) => o.proportion * 100),
        type: "scatter", mode: "markers", name: sample.label, showlegend: false,
        marker: { color: colour, size: 7 },
        hovertemplate: `${sample.label}: %{x:.4g} → %{y:.1f}%<extra></extra>`,
      });
    });
    const unit = samples.find((s) => s.unit)?.unit ?? null;
    const layout: Partial<Layout> = {
      xaxis: { title: { text: unit ? `Dose (${unit}, log scale)` : "Dose (log scale)" }, type: "log",
        showgrid: true, gridcolor: "#eef1f4", zeroline: false, linecolor: "#9ca3af", ticks: "outside" },
      yaxis: { title: { text: "Responding (%)" }, range: [-4, 104], showgrid: true, gridcolor: "#eef1f4",
        zeroline: false, linecolor: "#9ca3af", ticks: "outside", tickvals: [0, 25, 50, 75, 100] },
      legend: { orientation: "h", y: -0.22, font: { size: 11 } },
      paper_bgcolor: "white", plot_bgcolor: "white",
      margin: { l: 60, r: 20, t: 20, b: 70 }, hovermode: "closest", uirevision: "overlay",
    };
    return { data: traces, layout };
  }, [samples]);
  return <PlotlyChart data={data} layout={layout} config={CHART_CONFIG} className="w-full h-[380px]" />;
}

function ModelCard({ sample, model, selected, onSelect }: {
  sample: DoseResponseSample; model: DoseResponseModel; selected: boolean; onSelect: () => void;
}) {
  const ed50 = model.effective_doses.find((ed) => Math.abs(ed.level - 0.5) < 1e-9);
  const fit = model.goodness_of_fit_p;
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`rounded-lg border p-3 text-left transition ${
        selected ? "border-blue-500 bg-blue-950/30" : "border-gray-800 bg-gray-950/40 hover:border-gray-600"
      }`}
    >
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-sm font-semibold capitalize">{model.link}</span>
        {sample.best_model === model.link && (
          <span className="text-[11px] text-emerald-300">best fit</span>
        )}
      </div>
      <div className="mt-1 text-sm text-gray-200">
        {effectName(sample.unit, 0.5)} {withUnit(ed50?.dose, sample.unit)}
      </div>
      <div className="text-xs text-gray-400">
        slope {num(model.slope, 3)} ± {num(model.slope_se, 2)}
      </div>
      <div className="text-xs text-gray-400">
        fit p {fit === null ? "—" : fit.toFixed(3)}
        {model.heterogeneity_applied && <span className="text-amber-300"> · widened</span>}
      </div>
    </button>
  );
}

function SamplePanel({ sample }: { sample: DoseResponseSample }) {
  const [link, setLink] = useState(sample.best_model);
  const model = sample.models[link] ?? sample.models[sample.best_model];
  const usable = Object.values(sample.models).filter((m) => !m.error);
  const estimate: EffectiveDose | null =
    model.effective_doses.find((ed) => Math.abs(ed.level - 0.5) < 1e-9) ?? null;
  const unbounded = Boolean(estimate && estimate.dose && !estimate.lower);

  return (
    <section className="space-y-4 rounded-xl border border-gray-800 bg-gray-900 p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-semibold">{sample.label}</h3>
        <span className="text-xs text-gray-400">
          {sample.observed.length} dose levels ·{" "}
          {sample.observed.reduce((sum, o) => sum + o.total, 0)} individuals
        </span>
      </div>

      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Chip
          label={effectName(sample.unit, 0.5)}
          value={withUnit(estimate?.dose, sample.unit)}
          tone="good"
        />
        <Chip
          label="95% confidence interval"
          value={
            estimate?.lower && estimate?.upper
              ? `${num(estimate.lower)} – ${num(estimate.upper)}`
              : "not bounded"
          }
          tone={unbounded ? "warn" : "plain"}
        />
        <Chip label="Slope" value={`${num(model.slope, 3)} ± ${num(model.slope_se, 2)}`} />
        <Chip
          label="Goodness of fit"
          value={model.goodness_of_fit_p === null ? "no spare data" : `p = ${model.goodness_of_fit_p.toFixed(3)}`}
          tone={model.heterogeneity_applied ? "warn" : "plain"}
        />
      </div>

      <CurveChart sample={sample} model={model} />

      {usable.length > 1 && (
        <div>
          <div className="mb-2 text-xs uppercase tracking-wide text-gray-500">Model</div>
          <div className="grid gap-2 sm:grid-cols-2">
            {usable.map((m) => (
              <ModelCard key={m.link} sample={sample} model={m} selected={m.link === link}
                onSelect={() => setLink(m.link)} />
            ))}
          </div>
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full min-w-[520px] text-left text-sm">
          <thead className="text-xs uppercase tracking-wide text-gray-400">
            <tr className="border-b border-gray-800">
              <th className="py-2 pr-4 font-medium">Dose{sample.unit ? ` (${sample.unit})` : ""}</th>
              <th className="py-2 pr-4 font-medium">Affected</th>
              <th className="py-2 pr-4 font-medium">Group</th>
              <th className="py-2 pr-4 font-medium">Observed</th>
              <th className="py-2 font-medium">Fitted</th>
            </tr>
          </thead>
          <tbody>
            {sample.observed.map((o, i) => {
              const treatedIndex = sample.observed.filter((x) => !x.control).indexOf(o);
              const fitted = o.control ? null : model.fitted[treatedIndex];
              return (
                <tr key={`${o.dose}-${i}`} className="border-b border-gray-800/60 last:border-0">
                  <td className="py-2 pr-4 text-gray-200">
                    {num(o.dose)}
                    {o.control && <span className="ml-2 text-xs text-gray-500">control</span>}
                  </td>
                  <td className="py-2 pr-4 text-gray-200">{num(o.affected, 3)}</td>
                  <td className="py-2 pr-4 text-gray-200">{num(o.total, 3)}</td>
                  <td className="py-2 pr-4 text-gray-200">{(o.proportion * 100).toFixed(1)}%</td>
                  <td className="py-2 text-gray-400">
                    {fitted === null || fitted === undefined ? "—" : `${(fitted * 100).toFixed(1)}%`}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="grid gap-2 sm:grid-cols-3">
        {model.effective_doses.map((ed) => (
          <div key={ed.level} className="rounded-lg border border-gray-800 bg-gray-950/40 px-3 py-2">
            <div className="text-[11px] uppercase tracking-wide text-gray-500">
              {effectName(sample.unit, ed.level)}
            </div>
            <div className="text-sm text-gray-100">{withUnit(ed.dose, sample.unit)}</div>
            <div className="text-xs text-gray-400">
              {ed.lower && ed.upper ? `${num(ed.lower)} – ${num(ed.upper)}` : ed.note ?? "no interval"}
            </div>
          </div>
        ))}
      </div>

      {(sample.warnings.length > 0 || sample.notes.length > 0 || unbounded) && (
        <div className="space-y-1 rounded-lg border border-amber-900/60 bg-amber-950/20 p-3 text-sm text-amber-200">
          {sample.warnings.map((w) => <p key={w}>{w}</p>)}
          {unbounded && (
            <p>
              The slope is not precise enough for a bounded 95% interval. The estimate stands, but
              treat it as indicative until more dose levels are run.
            </p>
          )}
          {model.heterogeneity_applied && (
            <p>
              The groups scatter more than binomial sampling explains (heterogeneity{" "}
              {num(model.heterogeneity, 3)}), so the interval was widened accordingly.
            </p>
          )}
          {sample.notes.map((n) => <p key={n} className="text-gray-400">{n}</p>)}
        </div>
      )}

      <details className="text-sm text-gray-400">
        <summary className="cursor-pointer text-gray-300">How the file was read</summary>
        <ul className="mt-2 space-y-1">
          {Object.entries(sample.mapping).map(([field, column]) => (
            <li key={field}>
              <span className="text-gray-500">{field}</span> ← <span className="font-mono text-gray-200">{column}</span>
            </li>
          ))}
          {sample.control.abbott_applied && (
            <li>
              Control response {(sample.control.proportion * 100).toFixed(1)}%, removed from the
              treated groups with Abbott&apos;s correction.
            </li>
          )}
        </ul>
      </details>
    </section>
  );
}

export function DoseResponseView({ response }: { response: DoseResponseApiResponse }) {
  const { samples, comparison, summary } = response.results;

  const csv = () => {
    const rows = [["sample", "dose", "unit", "affected", "total", "proportion", "control"].join(",")];
    for (const s of samples) {
      for (const o of s.observed) {
        rows.push([csvCell(s.label), o.dose, csvCell(s.unit), o.affected, o.total,
          o.proportion.toFixed(6), o.control ? "yes" : "no"].join(","));
      }
    }
    rows.push("");
    rows.push(["sample", "model", "effect", "estimate", "ci_lower", "ci_upper", "slope", "slope_se",
      "fit_p"].join(","));
    for (const s of samples) {
      const m = s.models[s.best_model];
      for (const ed of m.effective_doses) {
        rows.push([csvCell(s.label), m.link, effectName(s.unit, ed.level), ed.dose ?? "",
          ed.lower ?? "", ed.upper ?? "", m.slope, m.slope_se, m.goodness_of_fit_p ?? ""].join(","));
      }
    }
    const blob = new Blob([rows.join("\n")], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "dose-response.csv";
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-5">
      <section className="rounded-xl border border-gray-800 bg-gray-900 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold">Dose-response result</h2>
            <p className="mt-1 text-sm text-gray-300">{summary}</p>
          </div>
          <button
            type="button"
            onClick={csv}
            className="rounded-lg border border-gray-700 px-3 py-1.5 text-sm text-gray-200 hover:border-gray-500"
          >
            Download CSV
          </button>
        </div>
        <p className="mt-3 text-xs text-gray-500">
          Fitted on log10(dose) with a binomial model; the 50% point and its interval come from
          Fieller&apos;s theorem. The untreated control is never part of the regression.
        </p>
      </section>

      {comparison && samples.length > 1 && (
        <section className="space-y-4 rounded-xl border border-gray-800 bg-gray-900 p-5">
          <h3 className="font-semibold">All samples</h3>
          <OverlayChart samples={samples} />
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-left text-sm">
              <thead className="text-xs uppercase tracking-wide text-gray-400">
                <tr className="border-b border-gray-800">
                  <th className="py-2 pr-4 font-medium">Sample</th>
                  <th className="py-2 pr-4 font-medium">50% effect</th>
                  <th className="py-2 pr-4 font-medium">95% CI</th>
                  <th className="py-2 font-medium">Potency vs {comparison.reference}</th>
                </tr>
              </thead>
              <tbody>
                {comparison.samples.map((s) => {
                  const ratio = s.ratio_to_reference;
                  const different = Boolean(ratio?.lower && ratio?.upper &&
                    (ratio.lower > 1 || ratio.upper < 1));
                  return (
                    <tr key={s.label} className="border-b border-gray-800/60 last:border-0">
                      <td className="py-2 pr-4 text-gray-200">{s.label}</td>
                      <td className="py-2 pr-4 text-gray-200">{withUnit(s.estimate?.dose, s.unit)}</td>
                      <td className="py-2 pr-4 text-gray-400">
                        {s.estimate?.lower && s.estimate?.upper
                          ? `${num(s.estimate.lower)} – ${num(s.estimate.upper)}`
                          : "not bounded"}
                      </td>
                      <td className="py-2">
                        {!ratio ? <span className="text-gray-500">—</span> : (
                          <span className={different ? "text-emerald-300" : "text-gray-300"}>
                            {num(ratio.ratio, 3)}×
                            {ratio.lower && ratio.upper && ` (${num(ratio.lower, 3)}–${num(ratio.upper, 3)})`}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="text-xs text-gray-500">
            A potency ratio whose interval excludes 1 means the two samples differ at the 5% level.
          </p>
        </section>
      )}

      {samples.map((sample) => (
        <SamplePanel key={`${sample.label}-${sample.filename ?? ""}`} sample={sample} />
      ))}
    </div>
  );
}
