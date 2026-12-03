"use client";

import React, { useEffect, useRef } from "react";
import type { Config, Data, Layout } from "plotly.js";

interface PlotlyChartProps {
  data: Data[];
  layout: Partial<Layout>;
  config?: Partial<Config>;
  className?: string;
}

export const PlotlyChart: React.FC<PlotlyChartProps> = ({
  data,
  layout,
  config,
  className = "w-full h-96",
}) => {
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let active = true;
    let plotlyInstance: typeof import("plotly.js-dist-min") | null = null;
    const el = containerRef.current;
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
