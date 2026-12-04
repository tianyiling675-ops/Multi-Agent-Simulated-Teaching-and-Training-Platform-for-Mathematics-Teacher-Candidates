/** Rasterize public SVG/crop projections before any provider receives pixels.
 * In particular, never pass an SVG containing an uncropped source to a provider. */
export async function prepareVisualAssets(images: string[]): Promise<string[]> {
  return Promise.all(images.map(async (image) => {
    if (!image.startsWith('data:image/svg+xml;base64,')) return image;
    try {
      const { default: sharp } = await import('sharp');
      const png = await sharp(Buffer.from(image.split(',')[1], 'base64'), { limitInputPixels: 16_000_000 })
        .resize({ width: 1600, height: 1000, fit: 'inside', withoutEnlargement: true }).png().toBuffer();
      return 'data:image/png;base64,'+png.toString('base64');
    } catch { return ''; } // Missing vision is safer than exposing source pixels.
  })).then((images) => images.filter(Boolean));
}
