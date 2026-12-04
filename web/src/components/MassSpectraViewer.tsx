"use client";

import React, { useMemo, useState } from "react";
import type { Annotations, Data, Layout } from "plotly.js";
import { PlotlyChart } from "./PlotlyChart";
import { formatPpm, matchScore } from "@/lib/identification";
import type {
  LibraryMatchEntry,
  MassCandidateEntry,
  SampleAnalysis,
  SpectrumPoint,
  TopSpectrumEntry,
} from "@/types/gcms";

interface MassSpectraViewerProps {
  samples: SampleAnalysis[];
  libraryMatches: LibraryMatchEntry[];
  massCandidates?: MassCandidateEntry[];
}

/** Name, score, formula, PubChem link and structure of a library match. */
function MatchDetails({ match }: { match: LibraryMatchEntry }) {
  const pc = match.pubchem;
  const score = matchScore(match);
  const formula = pc?.formula ?? match.formula;
  return (
    <div className="bg-gray-900 border border-gray-700 rounded-lg p-3 text-xs text-gray-300 space-y-2 md:w-64 shrink-0">
      <div className="text-[10px] uppercase tracking-wide text-gray-500">
        Library match{match.library_source ? ` · ${match.library_source}` : ""}
      </div>
      <div className="text-sm font-semibold text-cyan-300 break-words">{match.match_name}</div>
      <dl className="grid grid-cols-[auto,1fr] gap-x-2 gap-y-0.5">
        {score != null && (
          <>
            <dt className="text-gray-500">Score</dt>
            <dd>{score} / 1000</dd>
          </>
        )}
        {match.reverse_score != null && (
          <>
            <dt className="text-gray-500">Reverse</dt>
            <dd>{Math.round(match.reverse_score)}</dd>
          </>
        )}
        {formula && (
          <>
            <dt className="text-gray-500">Formula</dt>
            <dd className="font-mono">{formula}</dd>
          </>
        )}
        {pc?.monoisotopic_mass != null && (
          <>
            <dt className="text-gray-500">Mono. mass</dt>
            <dd>{pc.monoisotopic_mass.toFixed(4)}</dd>
          </>
        )}
        {pc?.iupac_name && (
          <>
            <dt className="text-gray-500">IUPAC</dt>
            <dd className="break-words">{pc.iupac_name}</dd>
          </>
        )}
      </dl>
      {pc?.image_url && (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={pc.image_url}
          alt={`Structure of ${match.match_name}`}
          width={200}
          height={200}
          loading="lazy"
          className="bg-white rounded mx-auto"
        />
      )}
      {pc?.url && (
        <a
          href={pc.url}
          target="_blank"
          rel="noopener noreferrer"
          className="block text-cyan-400 hover:text-cyan-300 underline decoration-dotted"
        >
          PubChem CID {pc.cid}
        </a>
      )}
    </div>
  );
}

/** Exact-mass candidates of an unmatched peak, clearly labelled as such. */
function CandidateDetails({ entries }: { entries: MassCandidateEntry[] }) {
  if (!entries.some((e) => e.candidates.length > 0)) return null;
  return (
    <div className="bg-gray-900 border border-amber-800/60 rounded-lg p-3 text-xs text-gray-300 space-y-2">
      <div className="text-[11px] font-semibold text-amber-300">
        Candidates by exact mass (not identified)
      </div>
      {entries.map((e) => (
        <div key={e.assumption} className="space-y-0.5">
          <div className="text-gray-500">
            Base peak m/z {e.ion_mz.toFixed(4)} as {e.assumption} → neutral mass {e.neutral_mass.toFixed(4)}, ±{e.ppm} ppm
          </div>
          {e.candidates.length === 0 ? (
            <div className="text-gray-600 pl-2">{e.error ?? "No PubChem compound in this window."}</div>
          ) : (
            <ul className="pl-2 space-y-0.5">
              {e.candidates.map((c) => (
                <li key={c.cid}>
                  <a
                    href={c.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-gray-200 hover:text-cyan-300 underline decoration-dotted"
                  >
                    {c.name}
                  </a>
                  <span className="text-gray-500">
                    {" "}
                    {c.formula ?? ""} · {formatPpm(c.ppm_error)} ppm
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
    </div>
  );
}

interface NormPoint {
  mz: number;
  intensity: number;
}

interface MatchedIonRow {
  mzA: number | null;
  intA: number;
  mzB: number | null;
  intB: number;
  deltaDa: number | null;
}

function normalizeSpectrum(spectrum: SpectrumPoint[]): NormPoint[] {
  if (!spectrum || spectrum.length === 0) return [];
  const maxIntensity = Math.max(
    ...spectrum.map((p) => p.intensity ?? p.relative_intensity ?? 0),
    0
  );
  if (maxIntensity === 0) {
    return spectrum.map((p) => ({ mz: p.mz, intensity: 0 }));
  }
  return spectrum.map((p) => ({
    mz: p.mz,
    intensity: ((p.intensity ?? p.relative_intensity ?? 0) / maxIntensity) * 100,
  }));
}

function createMzAnnotations(
  spectrum: NormPoint[],
  threshold = 8,
  mirrored = false
): Partial<Annotations>[] {
  return spectrum
    .filter((p) => p.intensity >= threshold)
    .slice(0, 25)
    .map((p) => ({
      x: p.mz,
      y: mirrored ? -p.intensity : p.intensity,
      text: p.mz.toFixed(1),
      showarrow: false,
      font: { family: "Arial, sans-serif", size: 9, color: "#334155" },
      xanchor: "center",
      yanchor: mirrored ? "top" : "bottom",
      yshift: mirrored ? -3 : 3,
    }));
}

function computeSpectrumComparison(
  specA: NormPoint[],
  specB: NormPoint[],
  toleranceDa: number
): {
  cosineSimilarity: number;
  matchedCount: number;
  rows: MatchedIonRow[];
} {
  if (specA.length === 0 || specB.length === 0) {
    return { cosineSimilarity: 0, matchedCount: 0, rows: [] };
  }

  const normA = Math.sqrt(specA.reduce((acc, p) => acc + p.intensity * p.intensity, 0));
  const normB = Math.sqrt(specB.reduce((acc, p) => acc + p.intensity * p.intensity, 0));
  if (normA === 0 || normB === 0) {
    return { cosineSimilarity: 0, matchedCount: 0, rows: [] };
  }

  const sortedA = [...specA]
    .map((p, idx) => ({ ...p, idx }))
    .sort((a, b) => b.intensity - a.intensity);
  const usedB = new Set<number>();
  const rows: MatchedIonRow[] = [];
  let dot = 0;
  let matchedCount = 0;

  for (const a of sortedA) {
    let bestJ = -1;
    let bestDelta = Infinity;
    for (let j = 0; j < specB.length; j++) {
      if (usedB.has(j)) continue;
      const delta = Math.abs(a.mz - specB[j].mz);
      if (delta <= toleranceDa && delta < bestDelta) {
        bestDelta = delta;
        bestJ = j;
      }
    }
    if (bestJ >= 0) {
      usedB.add(bestJ);
      const b = specB[bestJ];
      dot += a.intensity * b.intensity;
      matchedCount += 1;
      rows.push({
        mzA: a.mz,
        intA: a.intensity,
        mzB: b.mz,
        intB: b.intensity,
        deltaDa: b.mz - a.mz,
      });
    } else {
      rows.push({
        mzA: a.mz,
        intA: a.intensity,
        mzB: null,
        intB: 0,
        deltaDa: null,
      });
    }
  }

  specB.forEach((b, j) => {
    if (!usedB.has(j)) {
      rows.push({
        mzA: null,
        intA: 0,
        mzB: b.mz,
        intB: b.intensity,
        deltaDa: null,
      });
    }
  });

  rows.sort((r1, r2) => Math.max(r2.intA, r2.intB) - Math.max(r1.intA, r1.intB));

  return {
    cosineSimilarity: dot / (normA * normB),
    matchedCount,
    rows,
  };
}

function formatPeakLabel(spec: TopSpectrumEntry): string {
  const rt =
    spec.rt_minutes !== undefined ? ` — RT ${spec.rt_minutes.toFixed(3)} min` : "";
  const area =
    spec.area_percent !== undefined ? ` (${spec.area_percent.toFixed(1)}%)` : "";
  return `Peak #${spec.peak_number}${rt}${area}`;
}

export const MassSpectraViewer: React.FC<MassSpectraViewerProps> = ({
  samples,
  libraryMatches,
  massCandidates = [],
}) => {
  const hasMultipleSamples = samples.length > 1;
  const totalSpectraCount = samples.reduce(
    (sum, s) => sum + s.top_spectra_data.length,
    0
  );

  const [tab, setTab] = useState<"compare" | "single">(
    totalSpectraCount >= 2 ? "compare" : "single"
  );

  // Single spectrum state
  const [singleSampleIdx, setSingleSampleIdx] = useState<number>(0);
  const singleSample = samples[singleSampleIdx] ?? samples[0];
  const [singlePeakNum, setSinglePeakNum] = useState<number | null>(
    singleSample?.top_spectra_data[0]?.peak_number ?? null
  );

  // Compare 2 spectra state
  const [sampleAIdx, setSampleAIdx] = useState<number>(0);
  const [sampleBIdx, setSampleBIdx] = useState<number>(
    hasMultipleSamples ? 1 : 0
  );
  const sampleA = samples[sampleAIdx] ?? samples[0];
  const sampleB = samples[sampleBIdx] ?? samples[0];

  const [peakANum, setPeakANum] = useState<number | null>(
    sampleA?.top_spectra_data[0]?.peak_number ?? null
  );
  const [peakBNum, setPeakBNum] = useState<number | null>(
    hasMultipleSamples
      ? sampleB?.top_spectra_data[0]?.peak_number ?? null
      : sampleB?.top_spectra_data[1]?.peak_number ??
          sampleB?.top_spectra_data[0]?.peak_number ??
          null
  );
  const [compareStyle, setCompareStyle] = useState<"mirror" | "overlay">("mirror");
  const [toleranceDa, setToleranceDa] = useState<number>(0.5);

  const matchesMap = useMemo(
    () => new Map(libraryMatches.map((m) => [m.peak_number, m])),
    [libraryMatches]
  );

  const specAObj = useMemo(
    () =>
      sampleA?.top_spectra_data.find((s) => s.peak_number === peakANum) ??
      sampleA?.top_spectra_data[0] ??
      null,
    [sampleA, peakANum]
  );

  const specBObj = useMemo(
    () =>
      sampleB?.top_spectra_data.find((s) => s.peak_number === peakBNum) ??
      sampleB?.top_spectra_data[0] ??
      null,
    [sampleB, peakBNum]
  );

  const handleAutoMatchClosestRt = () => {
    if (!specAObj || !sampleB || sampleB.top_spectra_data.length === 0) return;
    const targetRt = specAObj.aligned_rt_minutes ?? specAObj.rt_minutes;
    if (targetRt === undefined) return;

    let bestPeak = sampleB.top_spectra_data[0];
    let bestDiff = Infinity;
    for (const cand of sampleB.top_spectra_data) {
      const candRt = cand.aligned_rt_minutes ?? cand.rt_minutes;
      if (candRt === undefined) continue;
      const diff = Math.abs(candRt - targetRt);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestPeak = cand;
      }
    }
    setPeakBNum(bestPeak.peak_number);
  };

  // --- Compare Plot Data ---
  const { comparePlot, comparisonStats } = useMemo(() => {
    if (!specAObj || !specBObj) {
      return { comparePlot: null, comparisonStats: null };
    }

    const normA = normalizeSpectrum(specAObj.spectrum_data);
    const normB = normalizeSpectrum(specBObj.spectrum_data);
    const stats = computeSpectrumComparison(normA, normB, toleranceDa);

    const allMzs = [...normA.map((p) => p.mz), ...normB.map((p) => p.mz)];
    let xRange: [number, number] | undefined;
    if (allMzs.length > 0) {
      const minMz = Math.min(...allMzs);
      const maxMz = Math.max(...allMzs);
      const pad = Math.max((maxMz - minMz) * 0.05, 5);
      xRange = [minMz - pad, maxMz + pad];
    }

    const nameA = `${sampleA.filename} — Peak #${specAObj.peak_number}`;
    const nameB = `${sampleB.filename} — Peak #${specBObj.peak_number}`;

    if (compareStyle === "mirror") {
      const data: Data[] = [
        {
          x: normA.map((p) => p.mz),
          y: normA.map((p) => p.intensity),
          type: "bar",
          width: 0.9,
          name: nameA,
          marker: { color: "#2563eb" },
          hovertemplate: `<b>${nameA}</b><br>m/z: %{x:.4f}<br>Rel. Int: %{y:.1f}%<extra></extra>`,
        },
        {
          x: normB.map((p) => p.mz),
          y: normB.map((p) => -p.intensity),
          customdata: normB.map((p) => p.intensity),
          type: "bar",
          width: 0.9,
          name: nameB,
          marker: { color: "#dc2626" },
          hovertemplate: `<b>${nameB}</b><br>m/z: %{x:.4f}<br>Rel. Int: %{customdata:.1f}%<extra></extra>`,
        },
      ];

      const layout: Partial<Layout> = {
        title: {
          text: `Mirror Spectrum Comparison (Cosine: ${stats.cosineSimilarity.toFixed(
            3
          )} | Matched Ions: ${stats.matchedCount})`,
          font: { size: 14 },
        },
        barmode: "overlay",
        xaxis: { title: { text: "m/z" }, range: xRange, showgrid: true, gridcolor: "#f3f4f6" },
        yaxis: {
          title: { text: "Relative Intensity (%)" },
          range: [-115, 115],
          tickvals: [-100, -50, 0, 50, 100],
          ticktext: ["100%", "50%", "0%", "50%", "100%"],
          zeroline: true,
          zerolinecolor: "#334155",
          zerolinewidth: 1.5,
          showgrid: true,
          gridcolor: "#f3f4f6",
        },
        paper_bgcolor: "white",
        plot_bgcolor: "white",
        legend: { orientation: "h", y: 1.12, x: 0 },
        margin: { l: 60, r: 20, t: 65, b: 45 },
        annotations: [
          ...createMzAnnotations(normA, 10, false),
          ...createMzAnnotations(normB, 10, true),
        ],
      };

      return { comparePlot: { data, layout }, comparisonStats: stats };
    }

    // Overlay style
    const data: Data[] = [
      {
        x: normA.map((p) => p.mz),
        y: normA.map((p) => p.intensity),
        type: "bar",
        width: 0.9,
        name: nameA,
        marker: { color: "rgba(37, 99, 235, 0.72)" },
        hovertemplate: `<b>${nameA}</b><br>m/z: %{x:.4f}<br>Rel. Int: %{y:.1f}%<extra></extra>`,
      },
      {
        x: normB.map((p) => p.mz),
        y: normB.map((p) => p.intensity),
        type: "bar",
        width: 0.9,
        name: nameB,
        marker: { color: "rgba(220, 38, 38, 0.60)" },
        hovertemplate: `<b>${nameB}</b><br>m/z: %{x:.4f}<br>Rel. Int: %{y:.1f}%<extra></extra>`,
      },
    ];

    const layout: Partial<Layout> = {
      title: {
        text: `Overlay Spectrum Comparison (Cosine: ${stats.cosineSimilarity.toFixed(
          3
        )} | Matched Ions: ${stats.matchedCount})`,
        font: { size: 14 },
      },
      barmode: "overlay",
      xaxis: { title: { text: "m/z" }, range: xRange, showgrid: true, gridcolor: "#f3f4f6" },
      yaxis: {
        title: { text: "Relative Intensity (%)" },
        range: [0, 112],
        showgrid: true,
        gridcolor: "#f3f4f6",
      },
      paper_bgcolor: "white",
      plot_bgcolor: "white",
      legend: { orientation: "h", y: 1.12, x: 0 },
      margin: { l: 60, r: 20, t: 65, b: 45 },
    };

    return { comparePlot: { data, layout }, comparisonStats: stats };
  }, [specAObj, specBObj, sampleA, sampleB, compareStyle, toleranceDa]);

  // --- Single Spectrum Plot Data ---
  const selectedSinglePeak = useMemo(
    () =>
      singleSample?.top_spectra_data.find((s) => s.peak_number === singlePeakNum) ??
      singleSample?.top_spectra_data[0] ??
      null,
    [singleSample, singlePeakNum]
  );

  const { queryPlot, libraryPlot } = useMemo(() => {
    if (!selectedSinglePeak) return { queryPlot: null, libraryPlot: null };

    const normQuery = normalizeSpectrum(selectedSinglePeak.spectrum_data);
    const match =
      singleSampleIdx === 0 ? matchesMap.get(selectedSinglePeak.peak_number) : undefined;
    let normLib: NormPoint[] = [];
    let sharedRange: [number, number] | undefined;

    if (match && match.library_spectrum && match.library_spectrum.length > 0) {
      normLib = normalizeSpectrum(match.library_spectrum);
      const allMzs = [...normQuery.map((p) => p.mz), ...normLib.map((p) => p.mz)];
      if (allMzs.length > 0) {
        const minMz = Math.min(...allMzs);
        const maxMz = Math.max(...allMzs);
        const pad = Math.max((maxMz - minMz) * 0.05, 5);
        sharedRange = [minMz - pad, maxMz + pad];
      }
    }

    const queryData: Data[] = [
      {
        x: normQuery.map((p) => p.mz),
        y: normQuery.map((p) => p.intensity),
        type: "bar",
        width: 1,
        name: "Query",
        marker: { color: "steelblue" },
        hovertemplate: "m/z: %{x:.4f}<br>Intensity: %{y:.2f}%<extra></extra>",
      },
    ];

    const queryLayout: Partial<Layout> = {
      title: {
        text: `${singleSample.filename} — Peak #${selectedSinglePeak.peak_number}${
          selectedSinglePeak.rt_minutes !== undefined
            ? ` (RT ${selectedSinglePeak.rt_minutes.toFixed(3)} min)`
            : ""
        }`,
      },
      xaxis: { title: { text: "m/z" }, range: sharedRange },
      yaxis: { title: { text: "Rel. Intensity (%)" }, range: [0, 112] },
      paper_bgcolor: "white",
      plot_bgcolor: "white",
      showlegend: false,
      margin: { l: 55, r: 20, t: 55, b: 45 },
      annotations: createMzAnnotations(normQuery, 5),
    };

    let libPlot: { data: Data[]; layout: Partial<Layout> } | null = null;
    if (match && normLib.length > 0) {
      const score = matchScore(match);
      const scoreText = score != null ? `${score}/1000` : "N/A";
      libPlot = {
        data: [
          {
            x: normLib.map((p) => p.mz),
            y: normLib.map((p) => p.intensity),
            type: "bar",
            width: 1,
            name: "Library",
            marker: { color: "darkred" },
            hovertemplate: "m/z: %{x:.4f}<br>Intensity: %{y:.2f}%<extra></extra>",
          },
        ],
        layout: {
          title: {
            text: `<b>Library match:</b> ${match.match_name} (Score: ${scoreText})`,
            font: { size: 13 },
          },
          xaxis: { title: { text: "m/z" }, range: sharedRange },
          yaxis: { title: { text: "Rel. Intensity (%)" }, range: [0, 112] },
          paper_bgcolor: "white",
          plot_bgcolor: "white",
          showlegend: false,
          margin: { l: 55, r: 20, t: 55, b: 45 },
          annotations: createMzAnnotations(normLib, 5),
        },
      };
    }

    return {
      queryPlot: { data: queryData, layout: queryLayout },
      libraryPlot: libPlot,
    };
  }, [selectedSinglePeak, singleSample, singleSampleIdx, matchesMap]);

  const selectedMatch =
    selectedSinglePeak && singleSampleIdx === 0
      ? matchesMap.get(selectedSinglePeak.peak_number)
      : undefined;
  const selectedCandidates =
    selectedSinglePeak && singleSampleIdx === 0
      ? massCandidates.filter((e) => e.peak_number === selectedSinglePeak.peak_number)
      : [];

  if (totalSpectraCount === 0) {
    return (
      <div className="bg-gray-900 border border-gray-700 rounded-lg p-6 text-center text-gray-400">
        No mass spectra data available.
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex gap-1.5 bg-gray-900 border border-gray-700 rounded-lg p-1">
          <button
            type="button"
            onClick={() => setTab("compare")}
            className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
              tab === "compare"
                ? "bg-blue-600 text-white"
                : "text-gray-300 hover:bg-gray-800"
            }`}
          >
            Compare 2 Spectra
          </button>
          <button
            type="button"
            onClick={() => setTab("single")}
            className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
              tab === "single"
                ? "bg-blue-600 text-white"
                : "text-gray-300 hover:bg-gray-800"
            }`}
          >
            Browse Single Spectra
          </button>
        </div>
      </div>

      {tab === "compare" ? (
        <div className="space-y-4">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 bg-gray-900 border border-gray-700 rounded-xl p-4">
            {/* Spectrum A Picker */}
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full bg-blue-500" />
                <span className="text-xs font-semibold uppercase tracking-wide text-blue-300">
                  Spectrum A (Top / Blue)
                </span>
              </div>
              {hasMultipleSamples && (
                <select
                  value={sampleAIdx}
                  onChange={(e) => {
                    const idx = Number(e.target.value);
                    setSampleAIdx(idx);
                    setPeakANum(samples[idx]?.top_spectra_data[0]?.peak_number ?? null);
                  }}
                  className="w-full px-3 py-2 text-xs bg-gray-950 border border-gray-700 rounded-lg text-white"
                >
                  {samples.map((s, idx) => (
                    <option key={`a-${s.filename}-${idx}`} value={idx}>
                      Sample {idx + 1}: {s.filename}
                    </option>
                  ))}
                </select>
              )}
              <select
                value={specAObj?.peak_number ?? ""}
                onChange={(e) => setPeakANum(Number(e.target.value))}
                className="w-full px-3 py-2 text-sm bg-gray-950 border border-gray-700 rounded-lg text-white"
              >
                {sampleA.top_spectra_data.map((spec) => (
                  <option key={`pa-${spec.peak_number}`} value={spec.peak_number}>
                    {formatPeakLabel(spec)}
                  </option>
                ))}
              </select>
            </div>

            {/* Spectrum B Picker */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="h-2.5 w-2.5 rounded-full bg-red-500" />
                  <span className="text-xs font-semibold uppercase tracking-wide text-red-300">
                    Spectrum B (Bottom / Red)
                  </span>
                </div>
                <button
                  type="button"
                  onClick={handleAutoMatchClosestRt}
                  className="text-xs text-cyan-400 hover:text-cyan-300 font-medium"
                >
                  Match closest RT to A
                </button>
              </div>
              {hasMultipleSamples && (
                <select
                  value={sampleBIdx}
                  onChange={(e) => {
                    const idx = Number(e.target.value);
                    setSampleBIdx(idx);
                    setPeakBNum(samples[idx]?.top_spectra_data[0]?.peak_number ?? null);
                  }}
                  className="w-full px-3 py-2 text-xs bg-gray-950 border border-gray-700 rounded-lg text-white"
                >
                  {samples.map((s, idx) => (
                    <option key={`b-${s.filename}-${idx}`} value={idx}>
                      Sample {idx + 1}: {s.filename}
                    </option>
                  ))}
                </select>
              )}
              <select
                value={specBObj?.peak_number ?? ""}
                onChange={(e) => setPeakBNum(Number(e.target.value))}
                className="w-full px-3 py-2 text-sm bg-gray-950 border border-gray-700 rounded-lg text-white"
              >
                {sampleB.top_spectra_data.map((spec) => (
                  <option key={`pb-${spec.peak_number}`} value={spec.peak_number}>
                    {formatPeakLabel(spec)}
                  </option>
                ))}
              </select>
            </div>

            {/* Controls bar */}
            <div className="lg:col-span-2 flex flex-wrap items-center justify-between gap-4 pt-2 border-t border-gray-800">
              <div className="flex flex-wrap items-center gap-4 text-xs">
                <label className="flex items-center gap-2 text-gray-300">
                  Plot style:
                  <select
                    value={compareStyle}
                    onChange={(e) =>
                      setCompareStyle(e.target.value as "mirror" | "overlay")
                    }
                    className="px-2.5 py-1 bg-gray-950 border border-gray-700 rounded text-white"
                  >
                    <option value="mirror">Head-to-Tail Mirror</option>
                    <option value="overlay">Overlay</option>
                  </select>
                </label>

                <label className="flex items-center gap-2 text-gray-300">
                  m/z tolerance:
                  <select
                    value={toleranceDa}
                    onChange={(e) => setToleranceDa(Number(e.target.value))}
                    className="px-2.5 py-1 bg-gray-950 border border-gray-700 rounded text-white"
                  >
                    <option value={0.1}>±0.1 Da</option>
                    <option value={0.3}>±0.3 Da</option>
                    <option value={0.5}>±0.5 Da</option>
                    <option value={1.0}>±1.0 Da</option>
                  </select>
                </label>
              </div>

              {comparisonStats && (
                <div className="flex items-center gap-4 text-xs">
                  <span className="px-2.5 py-1 rounded bg-gray-800 text-gray-200">
                    Cosine Similarity:{" "}
                    <strong className="text-cyan-400">
                      {comparisonStats.cosineSimilarity.toFixed(4)}
                    </strong>
                  </span>
                  <span className="px-2.5 py-1 rounded bg-gray-800 text-gray-200">
                    Matched Ions:{" "}
                    <strong className="text-white">
                      {comparisonStats.matchedCount}
                    </strong>
                  </span>
                </div>
              )}
            </div>
          </div>

          {comparePlot && (
            <div className="bg-white rounded-lg p-3 shadow-sm">
              <PlotlyChart
                data={comparePlot.data}
                layout={comparePlot.layout}
                className="w-full h-[430px]"
              />
            </div>
          )}

          {comparisonStats && comparisonStats.rows.length > 0 && (
            <div className="overflow-x-auto bg-gray-900 rounded-lg border border-gray-700 max-h-72">
              <table className="min-w-full text-xs text-left text-gray-300">
                <thead className="text-[11px] text-gray-400 uppercase bg-gray-800 sticky top-0">
                  <tr>
                    <th className="px-4 py-2.5">m/z (A)</th>
                    <th className="px-4 py-2.5">Rel. Int A (%)</th>
                    <th className="px-4 py-2.5">m/z (B)</th>
                    <th className="px-4 py-2.5">Rel. Int B (%)</th>
                    <th className="px-4 py-2.5">Δ m/z (B − A)</th>
                  </tr>
                </thead>
                <tbody>
                  {comparisonStats.rows.slice(0, 40).map((row, idx) => {
                    const matched = row.mzA !== null && row.mzB !== null;
                    return (
                      <tr
                        key={idx}
                        className={`border-b border-gray-800 ${
                          matched ? "bg-emerald-950/20" : ""
                        }`}
                      >
                        <td className="px-4 py-2 font-mono">
                          {row.mzA !== null ? row.mzA.toFixed(4) : "-"}
                        </td>
                        <td className="px-4 py-2">
                          {row.mzA !== null ? `${row.intA.toFixed(1)}%` : "-"}
                        </td>
                        <td className="px-4 py-2 font-mono">
                          {row.mzB !== null ? row.mzB.toFixed(4) : "-"}
                        </td>
                        <td className="px-4 py-2">
                          {row.mzB !== null ? `${row.intB.toFixed(1)}%` : "-"}
                        </td>
                        <td className="px-4 py-2 font-mono">
                          {row.deltaDa !== null ? (
                            <span className="text-emerald-400">
                              {row.deltaDa >= 0 ? "+" : ""}
                              {row.deltaDa.toFixed(4)}
                            </span>
                          ) : (
                            <span className="text-gray-500">Unmatched</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col md:flex-row gap-4">
          <div className="w-full md:w-1/4 bg-gray-900 border border-gray-700 rounded-lg p-3 overflow-y-auto max-h-[600px] space-y-2">
            {hasMultipleSamples && (
              <select
                value={singleSampleIdx}
                onChange={(e) => {
                  const idx = Number(e.target.value);
                  setSingleSampleIdx(idx);
                  setSinglePeakNum(
                    samples[idx]?.top_spectra_data[0]?.peak_number ?? null
                  );
                }}
                className="w-full px-2.5 py-1.5 text-xs bg-gray-950 border border-gray-700 rounded text-white"
              >
                {samples.map((s, idx) => (
                  <option key={`s-${s.filename}-${idx}`} value={idx}>
                    Sample {idx + 1}: {s.filename}
                  </option>
                ))}
              </select>
            )}
            <h4 className="text-sm font-semibold text-gray-200">
              Top Peaks by Intensity
            </h4>
            <div className="flex flex-col space-y-1.5">
              {singleSample.top_spectra_data.map((spec) => {
                const active =
                  selectedSinglePeak?.peak_number === spec.peak_number;
                return (
                  <button
                    key={spec.peak_number}
                    type="button"
                    onClick={() => setSinglePeakNum(spec.peak_number)}
                    className={`text-left px-3 py-2 rounded-md text-xs transition-colors ${
                      active
                        ? "bg-blue-600 text-white font-semibold"
                        : "bg-gray-800 text-gray-300 hover:bg-gray-700"
                    }`}
                  >
                    {formatPeakLabel(spec)}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="w-full md:w-3/4 flex flex-col gap-4">
            {queryPlot && (
              <div className="bg-white rounded-lg p-3 shadow-sm">
                <PlotlyChart
                  data={queryPlot.data}
                  layout={queryPlot.layout}
                  className="w-full h-80"
                />
              </div>
            )}

            {libraryPlot && (
              <div className="flex flex-col md:flex-row gap-3">
                <div className="bg-white rounded-lg p-3 shadow-sm flex-1 min-w-0">
                  <PlotlyChart
                    data={libraryPlot.data}
                    layout={libraryPlot.layout}
                    className="w-full h-80"
                  />
                </div>
                {selectedMatch && <MatchDetails match={selectedMatch} />}
              </div>
            )}
            {!libraryPlot && selectedMatch && <MatchDetails match={selectedMatch} />}
            {!selectedMatch && selectedCandidates.length > 0 && (
              <CandidateDetails entries={selectedCandidates} />
            )}
          </div>
        </div>
      )}
    </div>
  );
};
