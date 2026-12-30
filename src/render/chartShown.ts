// A picture of a chart for another application, also of one that no grid draws now.
import { flushSync, mount, unmount } from 'svelte';
import ChartView from '../ui/ChartView.svelte';
import { chartData } from '../model/chartdata';
import type { Workbook } from '../model/workbook';
import type { Chart } from '../model/types';
import { chartCanvas, chartPicture } from './chartPicture';

const MOST_BYTES = 2 * 1024 * 1024;

export interface ShownPicture { png: string; scale: number }

export async function shownChart(wb: Workbook, sheet: string, chart: Chart): Promise<{ picture: ShownPicture | 'later' | 'large'; series: string[] }> {
  const data = chartData(wb, sheet, chart);
  const series = data.series.map((one) => one.name).filter(Boolean);
  if (data.error) return { picture: 'later', series };
  const place = document.createElement('div');
  const view = mount(ChartView, { target: place, props: { chart, data } });
  let blob: Blob, scale: number;
  try {
    flushSync();
    const svg = place.querySelector('svg')!;
    const { width } = chartCanvas(svg);
    scale = Math.min(4, Math.max(1, width / svg.viewBox.baseVal.width));
    blob = await chartPicture(svg);
  } finally {
    void unmount(view);
  }
  if (blob.size > MOST_BYTES) return { picture: 'large', series };
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let at = 0; at < bytes.length; at += 4096) binary += String.fromCharCode(...bytes.subarray(at, at + 4096));
  return { picture: { png: btoa(binary), scale }, series };
}
