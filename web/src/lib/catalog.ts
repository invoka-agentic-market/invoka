/**
 * The kinds of analysis Invoka offers, grouped by family (Lab, Onchain, Forecast).
 * A service belongs to a category by its ENS label (for example gcms-profile → Lab · GC-MS).
 * To add a category: add it here; when its first service is published, give it a `match`.
 */
export type CategoryStatus = "live" | "soon";

export interface Category {
  id: string;
  group: "Lab" | "Onchain" | "Forecast";
  name: string;
  /** One line, shown on cards. */
  summary: string;
  /** What a report contains. */
  outputs: string[];
  status: CategoryStatus;
  /** Which service labels belong here. */
  match?: (label: string) => boolean;
}

export const CATEGORIES: Category[] = [
  {
    id: "lab-gcms",
    group: "Lab",
    name: "GC-MS",
    summary: "Profile, identify and compare the compounds in gas chromatography–mass spectrometry runs.",
    outputs: ["Peak table with retention times and areas", "Compound matches from a public spectral library", "Side-by-side comparison of samples"],
    status: "live",
    match: (label) => label.startsWith("gcms-"),
  },
  {
    id: "lab-ld50",
    group: "Lab",
    name: "LD50",
    summary: "Estimate the median lethal dose or concentration (LD50/LC50, also DL50/CL50) from dose–response data.",
    outputs: [
      "Fitted dose–response curve on a log-dose axis",
      "LD50/LC50 with a 95% confidence interval",
      "Probit and logit models, with a goodness-of-fit check",
    ],
    status: "live",
    match: (label) => label.startsWith("ld50-") || label.startsWith("lc50-"),
  },
  {
    id: "onchain-tx",
    group: "Onchain",
    name: "Transactions",
    summary: "Paste a transaction hash and get a plain-English explanation: who paid whom, what was called, what it cost.",
    outputs: [
      "One-line headline of what happened",
      "Decoded call, token transfers and ENS names",
      "Status, fee and explorer link, plus a short AI summary",
    ],
    status: "live",
    match: (label) => label.startsWith("explain-tx"),
  },
  {
    id: "forecast",
    group: "Forecast",
    name: "Forecast",
    summary: "Forecast a time series, with uncertainty bands you can plan around.",
    outputs: ["Forecast for the next periods", "80% and 95% intervals", "Backtest error on your own history"],
    status: "soon",
  },
];

/** "Lab · GC-MS"; just "Forecast" when the family and the category share a name. */
export const categoryLabel = (c: Category) => (c.group === c.name ? c.name : `${c.group} · ${c.name}`);

/** The category of a service, from its ENS label (null when none matches). */
export function categoryOf(label: string | undefined | null): Category | null {
  if (!label) return null;
  return CATEGORIES.find((c) => c.match?.(label)) ?? null;
}
