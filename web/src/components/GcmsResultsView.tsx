"use client";

import React, { useMemo, useState } from "react";
import type { Data, Layout } from "plotly.js";
import { ChromatogramPlot } from "./ChromatogramPlot";
import { MassSpectraViewer } from "./MassSpectraViewer";
import { PlotlyChart } from "./PlotlyChart";
import { SampleComparisonStats } from "./SampleComparisonStats";
import type { GcmsApiResponse, SampleAnalysis } from "@/types/gcms";

interface GcmsResultsViewProps {
  response: GcmsApiResponse;
}

export const GcmsResultsView: React.FC<GcmsResultsViewProps> = ({
  response,
}) => {
  const results = response.results;
  const libraryMatches = results.library_matches || [];
  const alignmentData = results.retention_time_deviation || [];
  const chromBefore = results.chromatograms_before_alignment || [];
  const chromAfter = results.chromatograms_after_alignment || [];

  // Normalize samples array (supports both updated multi-sample response and legacy single-sample response)
  const samples = useMemo<SampleAnalysis[]>(() => {
    if (results.samples && results.samples.length > 0) {
      return results.samples;
    }
    return [
      {
        filename: chromAfter[0]?.filename || "Primary Sample",
        shift_seconds: 0,
        total_scans: results.smoothed_chromatogram_data?.length ?? 0,
        rt_range_min: [0, 0],
        tic_max: 0,
        total_peak_area: (results.quantitative_report || []).reduce(
          (acc, p) => acc + p.peak_area,
          0
        ),
        raw_chromatogram_data: results.raw_chromatogram_data || [],
        smoothed_chromatogram_data: results.smoothed_chromatogram_data || [],
        aligned_chromatogram_data:
          chromAfter[0]?.data || results.smoothed_chromatogram_data || [],
        quantitative_report: results.quantitative_report || [],
        integrated_peaks_details: results.integrated_peaks_details || [],
        top_spectra_data: results.top_spectra_data || [],
      },
    ];
  }, [results, chromAfter]);

  const [tableSampleIdx, setTableSampleIdx] = useState<number>(0);
  const activeTableSample = samples[tableSampleIdx] ?? samples[0];
  const hasMonaMatches = libraryMatches.length > 0;

  const fullQuantReport = useMemo(() => {
    const matchMap = new Map(libraryMatches.map((m) => [m.peak_number, m]));
    return (activeTableSample?.quantitative_report || []).map((peak) => {
      const match = tableSampleIdx === 0 ? matchMap.get(peak.peak_number) : undefined;
      return {
        ...peak,
        match_name: match?.match_name ?? "N/A",
        similarity_score: match?.similarity_score ?? null,
      };
    });
  }, [activeTableSample, tableSampleIdx, libraryMatches]);

  // Peak table in retention-time order, as GC-MS software lists it.
  const top50Display = useMemo(
    () => [...fullQuantReport].sort((a, b) => a.rt_minutes - b.rt_minutes),
    [fullQuantReport]
  );
  const peakNames = useMemo(
    () => new Map(libraryMatches.filter((m) => m.match_name && m.match_name !== "Unknown").map((m) => [m.peak_number, m.match_name])),
    [libraryMatches]
  );
  const hasPeakShape = fullQuantReport.some((p) => p.peak_type !== undefined);
  const primary = samples[0];
  const skipped = (primary?.scan_selection?.groups ?? []).filter((g) => !g.used);

  const alignmentPlotData = useMemo<Data[]>(() => {
    if (alignmentData.length <= 1) return [];
    return alignmentData.map((fileObj) => ({
      x: fileObj.data.map((d) => d.rt_min),
      y: fileObj.data.map((d) => d.deviation_seconds),
      type: "scatter",
      mode: "lines",
      name: fileObj.filename,
      line: { width: 2 },
    }));
  }, [alignmentData]);

  const alignmentLayout = useMemo<Partial<Layout>>(
    () => ({
      title: { text: "Retention Time Deviation (Cross-Correlation Shift)" },
      xaxis: {
        title: { text: "Retention Time (min)" },
        showgrid: true,
        gridcolor: "#f3f4f6",
      },
      yaxis: {
        title: { text: "Shift Applied (seconds)" },
        showgrid: true,
        gridcolor: "#f3f4f6",
      },
      paper_bgcolor: "white",
      plot_bgcolor: "white",
      margin: { l: 55, r: 20, t: 45, b: 45 },
      showlegend: true,
      legend: { orientation: "h", y: -0.25 },
    }),
    []
  );

  const handleDownloadJson = () => {
    const blob = new Blob([JSON.stringify(response, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "gcms_analysis_result.json";
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadCsv = () => {
    const headers = [
      "peak_number", "rt_minutes", "peak_type", "width_minutes", "peak_height", "peak_area", "area_percent", "signal_to_noise",
      ...(hasMonaMatches ? ["match_name", "similarity_score"] : []),
    ];
    const rows = top50Display.map((r) => [
      r.peak_number, r.rt_minutes, r.peak_type ?? "", r.width_minutes ?? "", r.peak_height ?? "", r.peak_area, r.area_percent, r.signal_to_noise ?? "",
      ...(hasMonaMatches ? [`"${String(r.match_name).replace(/"/g, '""')}"`, r.similarity_score ?? ""] : []),
    ]);
    const csv = [headers.join(","), ...rows.map((row) => row.join(","))].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${activeTableSample.filename}_peaks.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-8">
      {/* Sample Summary Cards */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {samples.map((s, idx) => (
          <div
            key={`${s.filename}-${idx}`}
            className="bg-gray-900 border border-gray-800 rounded-xl p-4 space-y-2"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-white truncate">
                Sample {idx + 1}: {s.filename}
              </h3>
              <span className="text-xs px-2 py-0.5 rounded bg-gray-800 text-gray-300">
                Shift: {s.shift_seconds >= 0 ? "+" : ""}
                {s.shift_seconds.toFixed(1)}s
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs pt-1">
              <div>
                <div className="text-gray-500">Scans</div>
                <div className="font-semibold text-gray-200">
                  {s.total_scans.toLocaleString()}
                </div>
              </div>
              <div>
                <div className="text-gray-500">RT Range</div>
                <div className="font-semibold text-gray-200">
                  {s.rt_range_min[0].toFixed(2)}–{s.rt_range_min[1].toFixed(2)}m
                </div>
              </div>
              <div>
                <div className="text-gray-500">Peaks</div>
                <div className="font-semibold text-blue-400">
                  {s.quantitative_report.length}
                </div>
              </div>
              <div>
                <div className="text-gray-500">Max TIC</div>
                <div className="font-semibold text-gray-200">
                  {s.tic_max.toLocaleString()}
                </div>
              </div>
            </div>
          </div>
        ))}
      </div>

      {/* Download Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-gray-900/70 border border-gray-800 rounded-xl px-4 py-3">
        <span className="text-xs text-gray-400">
          Export quantitative peak table or full GC-MS JSON output
        </span>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={handleDownloadCsv}
            disabled={fullQuantReport.length === 0}
            className="px-3 py-1.5 text-xs font-medium rounded-lg bg-gray-700 hover:bg-gray-600 disabled:opacity-40 text-white transition-colors"
          >
            Download CSV
          </button>
          <button
            type="button"
            onClick={handleDownloadJson}
            className="px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-600 hover:bg-blue-500 text-white transition-colors"
          >
            Download JSON
          </button>
        </div>
      </div>

      {results.warnings && results.warnings.length > 0 && (
        <div className="bg-amber-950/60 border border-amber-700 text-amber-200 rounded-lg p-4 text-sm">
          <p className="font-semibold mb-1">Warnings</p>
          <ul className="list-disc list-inside space-y-1">
            {results.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Statistical Comparison & PCA (when 2+ samples) */}
      {results.comparison && (
        <SampleComparisonStats comparison={results.comparison} />
      )}

      {/* Chromatograms */}
      <section className="space-y-3">
        <h3 className="text-lg font-semibold text-gray-200">
          Chromatogram Plots
        </h3>
        {primary?.scan_selection && skipped.length > 0 && (
          <p className="text-xs text-gray-400">
            Chromatogram of <span className="text-gray-200">{primary.scan_selection.used_group}</span> (
            {primary.scan_selection.used_scans.toLocaleString()} of {primary.scan_selection.file_scans.toLocaleString()} scans,{" "}
            {primary.scan_selection.groups.find((g) => g.used)?.signal_percent ?? "—"}% of the signal). Left out:{" "}
            {skipped.map((g) => `${g.group}${g.targeted ? " (targeted)" : ""}`).join(", ")}. GC-MS software plots one scan
            function at a time; mixing them gives a saw-tooth trace.
          </p>
        )}
        <ChromatogramPlot
          samples={samples}
          chromatogramsBeforeAlignment={chromBefore}
          chromatogramsAfterAlignment={chromAfter}
          peakNames={peakNames}
        />
      </section>

      {/* Alignment Deviation */}
      {alignmentPlotData.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-lg font-semibold text-gray-200">
            File Alignment (Retention Time Deviation)
          </h3>
          <div className="bg-white rounded-lg p-3 shadow-sm">
            <PlotlyChart
              data={alignmentPlotData}
              layout={alignmentLayout}
              className="w-full h-72"
            />
          </div>
        </section>
      )}

      {/* Quantitative Report */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-lg font-semibold text-gray-200">
            Peak table
            <span className="text-sm font-normal text-gray-400 ml-2">
              ({fullQuantReport.length} peaks, by retention time)
            </span>
          </h3>
          {samples.length > 1 && (
            <select
              value={tableSampleIdx}
              onChange={(e) => setTableSampleIdx(Number(e.target.value))}
              className="px-3 py-1.5 text-xs bg-gray-900 border border-gray-700 rounded-lg text-white"
            >
              {samples.map((s, idx) => (
                <option key={`tbl-${s.filename}-${idx}`} value={idx}>
                  Sample {idx + 1}: {s.filename}
                </option>
              ))}
            </select>
          )}
        </div>

        {top50Display.length > 0 ? (
          <div className="overflow-x-auto bg-gray-900 rounded-lg border border-gray-700 max-h-96">
            <table className="min-w-full text-sm text-left text-gray-300">
              <thead className="text-xs text-gray-400 uppercase bg-gray-800 sticky top-0">
                <tr>
                  <th className="px-4 py-3">Peak</th>
                  <th className="px-4 py-3">RT (min)</th>
                  {hasPeakShape && <th className="px-4 py-3" title="B = on the baseline, V = valley shared with a neighbour">Type</th>}
                  {hasPeakShape && <th className="px-4 py-3" title="Width at half height">Width (min)</th>}
                  {hasPeakShape && <th className="px-4 py-3">Height</th>}
                  <th className="px-4 py-3">Area</th>
                  <th className="px-4 py-3">Area %</th>
                  {hasPeakShape && <th className="px-4 py-3">S/N</th>}
                  {hasMonaMatches && (
                    <>
                      <th className="px-5 py-3">Putative ID (MoNA)</th>
                      <th className="px-5 py-3">Score</th>
                    </>
                  )}
                </tr>
              </thead>
              <tbody>
                {top50Display.map((peak) => (
                  <tr
                    key={peak.peak_number}
                    className="border-b border-gray-800 hover:bg-gray-800/70 transition-colors"
                  >
                    <td className="px-4 py-3 font-medium text-white">
                      {peak.peak_number}
                    </td>
                    <td className="px-4 py-3">{peak.rt_minutes.toFixed(3)}</td>
                    {hasPeakShape && <td className="px-4 py-3 font-mono text-xs">{peak.peak_type ?? "—"}</td>}
                    {hasPeakShape && <td className="px-4 py-3">{peak.width_minutes != null ? peak.width_minutes.toFixed(3) : "—"}</td>}
                    {hasPeakShape && <td className="px-4 py-3">{peak.peak_height != null ? peak.peak_height.toExponential(2) : "—"}</td>}
                    <td className="px-4 py-3">{peak.peak_area.toExponential(3)}</td>
                    <td className="px-4 py-3">{peak.area_percent.toFixed(2)}%</td>
                    {hasPeakShape && <td className="px-4 py-3">{peak.signal_to_noise != null ? peak.signal_to_noise.toFixed(0) : "—"}</td>}
                    {hasMonaMatches && (
                      <>
                        <td className="px-5 py-3 font-medium text-cyan-400">
                          {peak.match_name !== "N/A" ? (
                            peak.match_name
                          ) : (
                            <span className="text-gray-500 italic">Unknown</span>
                          )}
                        </td>
                        <td className="px-5 py-3">
                          {peak.similarity_score !== null &&
                          peak.similarity_score !== undefined
                            ? peak.similarity_score.toFixed(3)
                            : "-"}
                        </td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <div className="bg-gray-900 border border-gray-700 p-4 rounded-lg text-gray-400">
            No peaks detected above the noise threshold.
          </div>
        )}
      </section>

      {/* Mass Spectra & 2-Spectra Comparison */}
      <section className="space-y-3">
        <h3 className="text-lg font-semibold text-gray-200">
          Mass Spectra &amp; 2-Spectra Comparison
        </h3>
        <MassSpectraViewer
          samples={samples}
          libraryMatches={libraryMatches}
        />
      </section>
    </div>
  );
};
