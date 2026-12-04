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
  /** Called with the point nearest to a click (Plotly's plotly_click, within ~20 px of a point). */
  onPointClick?: (point: ChartClick) => void;
  /** Called for any click inside the plotting area, in data coordinates (drags are ignored). */
  onPlotClick?: (x: number, y: number) => void;
}

interface PlotAxis {
  _offset: number;
  _length: number;
  p2d: (pixel: number) => number;
}

type ClickableElement = HTMLDivElement & {
  on?: (event: string, handler: (e: { points?: { curveNumber: number; x: unknown; y: unknown }[] }) => void) => void;
  removeAllListeners?: (event: string) => void;
  _fullLayout?: { xaxis?: PlotAxis; yaxis?: PlotAxis };
};

export const PlotlyChart: React.FC<PlotlyChartProps> = ({
  data,
  layout,
  config,
  className = "w-full h-96",
  onPointClick,
  onPlotClick,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  // The latest handlers, so a new callback does not redraw the chart.
  const clickRef = useRef(onPointClick);
  clickRef.current = onPointClick;
  const plotClickRef = useRef(onPlotClick);
  plotClickRef.current = onPlotClick;

  // Any click in the plotting area (not only near a data point), converted to data coordinates.
  // The press is caught on the chart; the release on the window, because Plotly covers the page
  // with its own drag layer while the button is down (the release never reaches the chart).
  useEffect(() => {
    const el = containerRef.current as ClickableElement | null;
    if (!el) return;
    let down: { x: number; y: number } | null = null;
    const onDown = (e: MouseEvent) => {
      down = { x: e.clientX, y: e.clientY };
    };
    const onUp = (e: MouseEvent) => {
      const start = down;
      down = null;
      if (!start || !plotClickRef.current) return;
      if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 5) return; // a drag (zoom), not a click
      const xa = el._fullLayout?.xaxis;
      const ya = el._fullLayout?.yaxis;
      if (!xa || !ya) return;
      const rect = el.getBoundingClientRect();
      const px = e.clientX - rect.left - xa._offset;
      const py = e.clientY - rect.top - ya._offset;
      if (px < 0 || px > xa._length || py < 0 || py > ya._length) return;
      const x = xa.p2d(px);
      const y = ya.p2d(py);
      if (Number.isFinite(x)) plotClickRef.current(x, y);
    };
    el.addEventListener("mousedown", onDown, true);
    window.addEventListener("mouseup", onUp, true);
    return () => {
      el.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("mouseup", onUp, true);
    };
  }, []);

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
