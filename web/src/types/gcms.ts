export interface ChromatogramPoint {
  rt_min: number;
  intensity: number;
}

export interface MultiChromatogramEntry {
  filename: string;
  data: ChromatogramPoint[];
}

export interface RetentionDeviationPoint {
  rt_min: number;
  deviation_seconds: number;
}

export interface RetentionDeviationEntry {
  filename: string;
  data: RetentionDeviationPoint[];
}

export interface QuantReportEntry {
  peak_number: number;
  rt_minutes: number;
  peak_area: number;
  area_percent: number;
}

export interface IntegratedPeakDetail {
  peak_number: number;
  rt_apex: number;
  rt_start: number;
  rt_end: number;
  peak_height: number;
  peak_area: number;
  rt_apex_min: number;
  rt_start_min: number;
  rt_end_min: number;
}

export interface SpectrumPoint {
  mz: number;
  intensity?: number;
  relative_intensity?: number;
}

export interface TopSpectrumEntry {
  peak_number: number;
  rt_minutes?: number;
  aligned_rt_minutes?: number;
  peak_height?: number;
  area_percent?: number;
  spectrum_data: SpectrumPoint[];
}

export interface LibraryMatchEntry {
  peak_number: number;
  match_name: string;
  similarity_score: number | null;
  library_spectrum?: SpectrumPoint[];
}

export interface SampleAnalysis {
  filename: string;
  shift_seconds: number;
  total_scans: number;
  rt_range_min: [number, number];
  tic_max: number;
  total_peak_area: number;
  raw_chromatogram_data: ChromatogramPoint[];
  smoothed_chromatogram_data: ChromatogramPoint[];
  aligned_chromatogram_data: ChromatogramPoint[];
  quantitative_report: QuantReportEntry[];
  integrated_peaks_details: IntegratedPeakDetail[];
  top_spectra_data: TopSpectrumEntry[];
}

export interface TicScatterPoint {
  rt_min: number;
  sample1_intensity: number;
  sample2_intensity: number;
}

export interface MatchedPeakRow {
  pair_id: string;
  sample1_peak: number;
  sample2_peak: number;
  rt_min: number;
  rt_diff_min: number;
  area1_percent: number;
  area2_percent: number;
  log2_fold_change: number;
  spectral_cosine: number | null;
}

export interface UnmatchedPeakRow {
  peak_number: number;
  rt_min: number;
  area_percent: number;
}

export interface BlandAltmanPoint {
  label: string;
  rt_min: number;
  mean_area_pct: number;
  diff_area_pct: number;
}

export interface SpectralPcaScore {
  sample_index: number;
  sample_name: string;
  peak_number: number;
  rt_min: number;
  area_percent: number;
  pair_id: string | null;
  pc1: number;
  pc2: number;
}

export interface SpectralPcaLoading {
  mz: number;
  pc1: number;
  pc2: number;
  magnitude: number;
}

export interface WholeSamplePcaScore {
  sample_index: number;
  sample_name: string;
  pc1: number;
  pc2: number;
}

export interface WholeSampleRtLoading {
  rt_min: number;
  pc1_loading: number;
}

export interface SampleComparison {
  sample1_name: string;
  sample2_name: string;
  verdict: {
    level: "high" | "moderate" | "low";
    label: string;
    summary: string;
  };
  tic_metrics: {
    pearson_r: number;
    r_squared: number;
    spearman_rho: number;
    cosine_similarity: number;
    bray_curtis_dissimilarity: number;
    regression: {
      slope: number;
      intercept: number;
    };
    scatter_points: TicScatterPoint[];
  };
  tis_comparison: {
    cosine_similarity: number;
    sample1_tis: { mz: number; relative_intensity: number }[];
    sample2_tis: { mz: number; relative_intensity: number }[];
  };
  peak_matching: {
    rt_tolerance_min: number;
    matched_count: number;
    sample1_total_peaks: number;
    sample2_total_peaks: number;
    jaccard_overlap: number;
    mean_spectral_cosine: number | null;
    peak_area_r_squared: number;
    matched_peaks: MatchedPeakRow[];
    unmatched_sample1: UnmatchedPeakRow[];
    unmatched_sample2: UnmatchedPeakRow[];
    bland_altman: {
      mean_bias: number;
      sd_diff: number;
      upper_loa: number;
      lower_loa: number;
      points: BlandAltmanPoint[];
    };
  };
  spectral_pca: {
    explained_variance_ratio: [number, number];
    scores: SpectralPcaScore[];
    loadings: SpectralPcaLoading[];
  };
  whole_sample_pca: {
    explained_variance_ratio: [number, number];
    scores: WholeSamplePcaScore[];
    rt_loadings: WholeSampleRtLoading[];
  };
}

export interface GcmsAnalysisResults {
  samples?: SampleAnalysis[];
  quantitative_report: QuantReportEntry[];
  integrated_peaks_details: IntegratedPeakDetail[];
  top_spectra_data: TopSpectrumEntry[];
  raw_chromatogram_data: ChromatogramPoint[];
  smoothed_chromatogram_data: ChromatogramPoint[];
  chromatograms_before_alignment?: MultiChromatogramEntry[];
  chromatograms_after_alignment: MultiChromatogramEntry[];
  retention_time_deviation: RetentionDeviationEntry[];
  library_matches: LibraryMatchEntry[];
  comparison?: SampleComparison | null;
  warnings?: string[];
}

export interface GcmsApiResponse {
  status: "success" | "error";
  error: string | null;
  results: GcmsAnalysisResults;
}
