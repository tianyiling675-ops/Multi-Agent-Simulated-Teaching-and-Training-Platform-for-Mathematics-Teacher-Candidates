import { expect, it } from 'vitest';
import { slideSchema } from '@/lib/teacher-training/classroom-contracts';
import { blankSlide } from '@/lib/teacher-training/slides';

const chart = {
  id: 'chart',
  type: 'chart',
  left: 0,
  top: 0,
  width: 100,
  height: 100,
  rotate: 0,
  chartType: 'bar',
  themeColors: ['#000000'],
  data: { labels: ['A'], legends: ['数值'], series: [[1]] },
};
const valid = (element: unknown) =>
  slideSchema.safeParse({ ...blankSlide('test'), elements: [element] }).success;

it('rejects chart data that would crash the renderer before it can enter a frozen material', () => {
  expect(valid(chart)).toBe(true);
  expect(valid({ ...chart, data: { labels: ['A'], series: [[1]] } })).toBe(false);
  expect(valid({ ...chart, data: { ...chart.data, series: [null] } })).toBe(false);
  expect(valid({ ...chart, data: { ...chart.data, series: [[Infinity]] } })).toBe(false);
  expect(valid({ ...chart, chartType: 'unknown' })).toBe(false);
});

it('rejects malformed table cells before student context projection', () => {
  const table = {
    ...chart,
    type: 'table',
    colWidths: [1],
    data: [[{ id: 'cell', text: '文本', colspan: 1, rowspan: 1 }]],
  };
  expect(valid(table)).toBe(true);
  expect(valid({ ...table, data: [[null]] })).toBe(false);
  expect(valid({ ...table, data: [[{ id: 'cell', colspan: 1, rowspan: 1 }]] })).toBe(false);
});
