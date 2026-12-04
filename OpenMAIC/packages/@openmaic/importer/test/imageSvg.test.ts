import { describe, expect, it } from 'vitest';
import { parseXml } from '../src/parser/XmlParser';
import { parsePicNode } from '../src/model/nodes/PicNode';
import { pictureToElement } from '../src/serializer/imageSerializer';
import { minimalCtx } from './helpers';

const svg =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 60"><path d="M0 30H300"/></svg>';
const bytes = new TextEncoder().encode(svg);
function picture(withSvg = true, withPreview = true) {
  return parsePicNode(
    parseXml(`<p:pic
    xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
    xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
    xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
    xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main">
    <p:nvPicPr><p:cNvPr id="3" name="Formula"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr>
    <p:blipFill><a:blip ${withPreview ? 'r:embed="preview"' : ''}>
      ${withSvg ? '<a:extLst><a:ext uri="unrelated"/><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}"><asvg:svgBlip r:embed="vector"/></a:ext></a:extLst>' : ''}
    </a:blip><a:srcRect t="5000"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>
    <p:spPr><a:xfrm><a:off x="914400" y="914400"/><a:ext cx="2743200" cy="548640"/></a:xfrm></p:spPr>
  </p:pic>`),
  );
}
async function render(
  options: {
    extension?: boolean;
    preview?: boolean;
    missingRel?: boolean;
    missingFile?: boolean;
    svgBytes?: Uint8Array;
    target?: string;
  } = {},
) {
  const ctx = minimalCtx();
  ctx.slide.rels = new Map([
    ['preview', { type: 'image', target: '../media/preview.png' }],
    ...(!options.missingRel
      ? [['vector', { type: 'image', target: options.target ?? '../media/formula.svg' }] as const]
      : []),
  ]);
  ctx.presentation.media = new Map([
    ['ppt/media/preview.png', new Uint8Array([1, 2, 3])],
    ...(!options.missingFile
      ? [['ppt/media/formula.svg', options.svgBytes ?? bytes] as const]
      : []),
  ]);
  return pictureToElement(picture(options.extension, options.preview), ctx, 0);
}
describe('SVG picture alternatives', () => {
  it('keeps the scalable source instead of the Office raster preview', async () => {
    expect(picture().svgBlipEmbed).toBe('vector');
    const result = await render();
    expect(result.type).toBe('image');
    expect('src' in result && result.src).toBe(
      `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
    );
    expect(result).toMatchObject({
      left: 72,
      top: 72,
      width: 216,
      height: 43.2,
      rect: { t: 5, b: 0, l: 0, r: 0 },
    });
  });
  it('can display an SVG without a raster preview', async () => {
    expect(
      'src' in (await render({ preview: false })) && (await render({ preview: false })).src,
    ).toMatch(/^data:image\/svg\+xml/);
  });
  it.each([
    { extension: false },
    { missingRel: true },
    { missingFile: true },
    { svgBytes: new Uint8Array() },
    { svgBytes: new TextEncoder().encode('<not-svg/>') },
    { target: '../media/not-an-svg.png' },
  ])('retains the preview when an SVG is unavailable (%j)', async (options) => {
    const result = await render(options);
    expect('src' in result && result.src).toBe('data:image/png;base64,AQID');
  });
});
