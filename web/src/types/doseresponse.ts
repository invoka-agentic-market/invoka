/** Result shape of the ld50-fit service (api/app/doseresponse.py). */

export interface EffectiveDose {
  level: number;
  dose: number | null;
  lower?: number | null;
  upper?: number | null;
  note?: string;
}

export interface DoseResponseModel {
  link: "probit" | "logit";
  intercept: number;
  slope: number;
  slope_se: number;
  deviance: number;
  chi_square: number;
  df: number;
  goodness_of_fit_p: number | null;
  heterogeneity: number;
  heterogeneity_applied: boolean;
  effective_doses: EffectiveDose[];
  fitted: number[];
  error?: string;
}

export interface DoseObservation {
  dose: number;
  affected: number;
  total: number;
  proportion: number;
  control: boolean;
}

export interface DoseResponseSample {
  label: string;
  filename?: string;
  unit: string | null;
  mapping: Record<string, string>;
  notes: string[];
  observed: DoseObservation[];
  control: { present: boolean; proportion: number; abbott_applied: boolean };
  models: Record<string, DoseResponseModel>;
  best_model: string;
  estimate: EffectiveDose | null;
  curve: { dose: number[]; proportion: number[] };
  warnings: string[];
}

export interface PotencyRatio {
  ratio: number;
  lower: number | null;
  upper: number | null;
}

export interface DoseResponseResults {
  samples: DoseResponseSample[];
  comparison: {
    reference: string;
    samples: { label: string; estimate: EffectiveDose | null; unit: string | null;
      ratio_to_reference: PotencyRatio | null }[];
  } | null;
  summary: string;
}

export interface DoseResponseApiResponse {
  status?: string;
  results: DoseResponseResults;
}

/** True when a run came from the dose-response service rather than GC-MS. */
export function isDoseResponse(value: unknown): value is DoseResponseApiResponse {
  const results = (value as DoseResponseApiResponse | null)?.results;
  const first = results?.samples?.[0] as DoseResponseSample | undefined;
  return Boolean(first && "estimate" in first && "curve" in first);
}
