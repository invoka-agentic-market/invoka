"use client";

import React, { useMemo, useState } from "react";
import type { Data, Layout } from "plotly.js";
import { PlotlyChart } from "./PlotlyChart";
import type {
  ChromatogramPoint,
  MultiChromatogramEntry,
  SampleAnalysis,
} from "@/types/gcms";

interface ChromatogramPlotProps {
  samples: SampleAnalysis[];
  chromatogramsBeforeAlignment: MultiChromatogramEntry[];
  chromatogramsAfterAlignment: MultiChromatogramEntry[];
}

type MultiViewMode = "aligned" | "unaligned" | "difference" | "peaks";

const TRACE_COLORS = [
  "#2563eb",
  "#ea580c",
  "#16a34a",
  "#dc2626",
  "#9333ea",
  "#0891b2",
];

function interpolateIntensity(points: ChromatogramPoint[], rtMin: number): number {
  if (points.length === 0) return 0;
  if (rtMin <= points[0].rt_min) return points[0].intensity;
  const last = points[points.length - 1];
  if (rtMin >= last.rt_min) return last.intensity;

  let lo = 0;
  let hi = points.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid].rt_min <= rtMin) lo = mid;
    else hi = mid;
  }
  const p0 = points[lo];
  const p1 = points[hi];
  const span = p1.rt_min - p0.rt_min;
  if (span <= 0) return p0.intensity;
  const t = (rtMin - p0.rt_min) / span;
  return p0.intensity + t * (p1.intensity - p0.intensity);
}

export const ChromatogramPlot: React.FC<ChromatogramPlotProps> = ({
  samples,
  chromatogramsBeforeAlignment,
  chromatogramsAfterAlignment,
}) => {
  const isMultiFile = samples.length > 1;
  const [multiMode, setMultiMode] = useState<MultiViewMode>("aligned");
  const [selectedSampleIdx, setSelectedSampleIdx] = useState<number>(0);
  const [showRawOverlay, setShowRawOverlay] = useState<boolean>(false);

  const activeSample = samples[selectedSampleIdx] ?? samples[0];

  const { plotData, layout } = useMemo(() => {
    // --- Multi-file comparison views ---
    if (isMultiFile && (multiMode === "aligned" || multiMode === "unaligned")) {
      const series =
        multiMode === "unaligned" && chromatogramsBeforeAlignment.length > 0
          ? chromatogramsBeforeAlignment
          : chromatogramsAfterAlignment;

      let globalMax = 0;
      const traces: Data[] = series.map((file, idx) => {
        const fileMax = Math.max(...file.data.map((p) => p.intensity), 0);
        if (fileMax > globalMax) globalMax = fileMax;
        return {
          x: file.data.map((p) => p.rt_min),
          y: file.data.map((p) => p.intensity),
          type: "scatter",
          mode: "lines",
          name: file.filename,
          line: {
            color: TRACE_COLORS[idx % TRACE_COLORS.length],
            width: 2,
          },
          opacity: 0.85,
          hovertemplate: `<b>${file.filename}</b><br>RT: %{x:.3f} min<br>Int: %{y:.0f}<extra></extra>`,
        };
      });

      const plotLayout: Partial<Layout> = {
        title: {
          text:
            multiMode === "unaligned"
              ? "Chromatogram Overlay (Before Alignment)"
              : "Chromatogram Overlay (After Alignment)",
        },
        xaxis: {
          title: { text: "Retention Time (minutes)" },
          showgrid: true,
          gridcolor: "#e5e7eb",
          zeroline: false,
        },
        yaxis: {
          title: { text: "Intensity" },
          range: [0, globalMax > 0 ? globalMax * 1.12 : 1],
          showgrid: true,
          gridcolor: "#e5e7eb",
        },
        showlegend: true,
        legend: { orientation: "h", y: 1.12, x: 0 },
        paper_bgcolor: "white",
        plot_bgcolor: "white",
        margin: { l: 65, r: 20, t: 55, b: 50 },
        hovermode: "x unified",
        dragmode: "zoom",
      };

      return { plotData: traces, layout: plotLayout };
    }

    if (isMultiFile && multiMode === "difference") {
      const s1 = samples[0];
      const s2 = samples[1];
      const s1Points = s1.aligned_chromatogram_data;
      const s2Points = s2.aligned_chromatogram_data;

      const diffY = s1Points.map(
        (p) => interpolateIntensity(s2Points, p.rt_min) - p.intensity
      );
      const maxAbs = Math.max(...diffY.map((v) => Math.abs(v)), 1);

      const traces: Data[] = [
        {
          x: s1Points.map((p) => p.rt_min),
          y: diffY,
          type: "scatter",
          mode: "lines",
          name: `${s2.filename} - ${s1.filename}`,
          fill: "tozeroy",
          fillcolor: "rgba(147, 51, 234, 0.16)",
          line: { color: "#7e22ce", width: 1.8 },
          hovertemplate:
            "RT: %{x:.3f} min<br>Diff (S2 - S1): %{y:+.0f}<extra></extra>",
        },
      ];

      const plotLayout: Partial<Layout> = {
        title: {
          text: `Difference Chromatogram (${s2.filename} − ${s1.filename})`,
        },
        xaxis: {
          title: { text: "Retention Time (minutes)" },
          showgrid: true,
          gridcolor: "#e5e7eb",
        },
        yaxis: {
          title: { text: "Intensity Difference" },
          range: [-maxAbs * 1.12, maxAbs * 1.12],
          showgrid: true,
          gridcolor: "#e5e7eb",
          zeroline: true,
          zerolinecolor: "#6b7280",
          zerolinewidth: 1.5,
        },
        showlegend: true,
        legend: { orientation: "h", y: 1.12, x: 0 },
        paper_bgcolor: "white",
        plot_bgcolor: "white",
        margin: { l: 65, r: 20, t: 55, b: 50 },
        hovermode: "closest",
        dragmode: "zoom",
      };

      return { plotData: traces, layout: plotLayout };
    }

    // --- Single-sample peak integration view ---
    if (!activeSample || activeSample.smoothed_chromatogram_data.length === 0) {
      return { plotData: [] as Data[], layout: {} as Partial<Layout> };
    }

    const smoothed = activeSample.smoothed_chromatogram_data;
    const raw = activeSample.raw_chromatogram_data;
    const integratedPeaks = activeSample.integrated_peaks_details;
    const quantReport = activeSample.quantitative_report;
    const maxInt = Math.max(
      ...smoothed.map((p) => p.intensity),
      ...(showRawOverlay ? raw.map((p) => p.intensity) : [0]),
      0
    );

    const peakDetailsMap = new Map(
      integratedPeaks.map((p) => [p.peak_number, p])
    );
    const top50 = [...quantReport]
      .sort((a, b) => b.area_percent - a.area_percent)
      .slice(0, 50);

    const peakAreaTraces: Data[] = integratedPeaks.map((peak) => {
      const points = smoothed.filter(
        (p) => p.rt_min >= peak.rt_start_min && p.rt_min <= peak.rt_end_min
      );
      return {
        x: points.map((p) => p.rt_min),
        y: points.map((p) => p.intensity),
        type: "scatter",
        mode: "lines",
        fill: "tozeroy",
        fillcolor: "rgba(59, 130, 246, 0.28)",
        line: { width: 0 },
        name: `Peak #${peak.peak_number}`,
        hoverinfo: "skip",
        showlegend: false,
      };
    });

    const traces: Data[] = [...peakAreaTraces];

    if (showRawOverlay && raw.length > 0) {
      traces.push({
        x: raw.map((p) => p.rt_min),
        y: raw.map((p) => p.intensity),
        type: "scatter",
        mode: "lines",
        name: "Raw TIC",
        line: { color: "#9ca3af", width: 1.2 },
        opacity: 0.75,
        hovertemplate: "Raw RT: %{x:.3f} min<br>Int: %{y:.0f}<extra></extra>",
      });
    }

    traces.push({
      x: smoothed.map((p) => p.rt_min),
      y: smoothed.map((p) => p.intensity),
      type: "scatter",
      mode: "lines",
      name: "Smoothed TIC",
      line: { color: "#2563eb", width: 2 },
      hovertemplate: "RT: %{x:.3f} min<br>Intensity: %{y:.0f}<extra></extra>",
    });

    if (top50.length > 0) {
      traces.push({
        x: top50.map((p) => p.rt_minutes),
        y: top50.map((p) => peakDetailsMap.get(p.peak_number)?.peak_height ?? 0),
        text: top50.map((p) => `#${p.peak_number}`),
        type: "scatter",
        mode: "text+markers",
        name: "Top Peaks",
        textposition: "top center",
        textfont: { family: "Arial, sans-serif", size: 10, color: "#b91c1c" },
        marker: {
          symbol: "circle",
          color: "crimson",
          size: 8,
          line: { color: "white", width: 1.5 },
        },
        hovertemplate: "<b>Peak %{text}</b><br>RT: %{x:.3f} min<extra></extra>",
      });
    }

    const plotLayout: Partial<Layout> = {
      title: { text: `Chromatogram & Integrated Peaks — ${activeSample.filename}` },
      xaxis: {
        title: { text: "Retention Time (minutes)" },
        showgrid: true,
        gridcolor: "#e5e7eb",
        zeroline: false,
      },
      yaxis: {
        title: { text: "Intensity" },
        range: [0, maxInt > 0 ? maxInt * 1.12 : 1],
        showgrid: true,
        gridcolor: "#e5e7eb",
      },
      showlegend: true,
      legend: { orientation: "h", y: 1.12, x: 0 },
      paper_bgcolor: "white",
      plot_bgcolor: "white",
      margin: { l: 65, r: 20, t: 55, b: 50 },
      hovermode: "closest",
      dragmode: "zoom",
    };

    return { plotData: traces, layout: plotLayout };
  }, [
    isMultiFile,
    multiMode,
    chromatogramsBeforeAlignment,
    chromatogramsAfterAlignment,
    samples,
    activeSample,
    showRawOverlay,
  ]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {isMultiFile ? (
          <div className="flex flex-wrap gap-1.5 bg-gray-900 border border-gray-700 rounded-lg p-1">
            {(
              [
                ["aligned", "Aligned Overlay"],
                ["unaligned", "Before Alignment"],
                ["difference", "Difference (S2 − S1)"],
                ["peaks", "Sample Peaks"],
              ] as const
            ).map(([mode, label]) => (
              <button
                key={mode}
                type="button"
                onClick={() => setMultiMode(mode)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                  multiMode === mode
                    ? "bg-blue-600 text-white"
                    : "text-gray-300 hover:bg-gray-800"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        ) : (
          <div className="text-xs text-gray-400">
            Showing smoothed TIC, integrated peak areas, and top 50 apex markers.
          </div>
        )}

        {(!isMultiFile || multiMode === "peaks") && (
          <div className="flex flex-wrap items-center gap-3">
            {isMultiFile && (
              <select
                value={selectedSampleIdx}
                onChange={(e) => setSelectedSampleIdx(Number(e.target.value))}
                className="px-2.5 py-1.5 text-xs bg-gray-900 border border-gray-700 rounded-lg text-white"
              >
                {samples.map((s, idx) => (
                  <option key={`${s.filename}-${idx}`} value={idx}>
                    Sample {idx + 1}: {s.filename}
                  </option>
                ))}
              </select>
            )}
            <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showRawOverlay}
                onChange={(e) => setShowRawOverlay(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-gray-600 bg-gray-900 text-blue-600"
              />
              Show Raw TIC overlay
            </label>
          </div>
        )}
      </div>

      {plotData.length > 0 ? (
        <div className="bg-white border border-gray-200 rounded-lg p-4 shadow-sm">
          <PlotlyChart
            data={plotData}
            layout={layout}
            config={{
              modeBarButtonsToRemove: ["select2d", "lasso2d", "toggleSpikelines"],
            }}
            className="w-full h-96"
          />
          <p className="text-xs text-gray-500 mt-2 text-center">
            Click and drag to zoom. Double-click to reset view.
          </p>
        </div>
      ) : (
        <div className="h-80 rounded-lg bg-gray-900 border border-gray-700 flex items-center justify-center text-gray-400">
          Chromatogram data not available.
        </div>
      )}
    </div>
  );
};
