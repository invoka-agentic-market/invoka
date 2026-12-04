"use client";

import React, { useEffect, useRef } from "react";
import type { Config, Data, Layout } from "plotly.js";

/** The clicked point: its trace (curveNumber), x and y. */
export interface ChartClick {
  curveNumber: number;
  x: number;
  y: number;
}

interface PlotlyChartProps {
  data: Data[];
  layout: Partial<Layout>;
  config?: Partial<Config>;
  className?: string;
  /** Called with the point nearest to a click (Plotly's plotly_click). */
  onPointClick?: (point: ChartClick) => void;
}

type ClickableElement = HTMLDivElement & {
  on?: (event: string, handler: (e: { points?: { curveNumber: number; x: unknown; y: unknown }[] }) => void) => void;
  removeAllListeners?: (event: string) => void;
};

export const PlotlyChart: React.FC<PlotlyChartProps> = ({
  data,
  layout,
  config,
  className = "w-full h-96",
  onPointClick,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  // The latest handler, so a new callback does not redraw the chart.
  const clickRef = useRef(onPointClick);
  clickRef.current = onPointClick;

  useEffect(() => {
    let active = true;
    let plotlyInstance: typeof import("plotly.js-dist-min") | null = null;
    const el = containerRef.current as ClickableElement | null;
    if (!el) return;

    (async () => {
      const Plotly = await import("plotly.js-dist-min");
      if (!active || !containerRef.current) return;
      plotlyInstance = Plotly;
      await Plotly.react(
        containerRef.current,
        data,
        layout,
        {
          responsive: true,
          displaylogo: false,
          ...config,
        }
      );
      if (!active) return;
      el.removeAllListeners?.("plotly_click");
      el.on?.("plotly_click", (event) => {
        const p = event.points?.[0];
        if (!p || !clickRef.current) return;
        const x = Number(p.x);
        const y = Number(p.y);
        if (Number.isFinite(x)) clickRef.current({ curveNumber: p.curveNumber, x, y });
      });
    })();

    return () => {
      active = false;
      if (plotlyInstance && el) {
        plotlyInstance.purge(el);
      }
    };
  }, [data, layout, config]);

  return <div ref={containerRef} className={className} />;
};
