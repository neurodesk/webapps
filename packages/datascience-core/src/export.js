import { canvasToPngBlob, readGenomicsPalette } from '@neurodesk/genomics-core/plots';
import { paintChart } from './charts.js';

// One 8 × 5 inch page containing a 400 dpi JPEG. Only ASCII PDF syntax and
// encoder-produced image bytes enter these streams, never arbitrary labels.
async function figurePdf(canvas) {
  const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.98));
  if (!jpeg) throw new Error('Could not encode the figure.');
  const parts = [];
  const offsets = [0];
  let position = 0;
  function write(value) {
    parts.push(value);
    position += typeof value === 'string' ? value.length : value.size;
  }
  function object(content, stream) {
    offsets.push(position);
    write((offsets.length - 1) + ' 0 obj\n<< ' + content);
    if (stream) {
      write(' /Length ' + stream.size + ' >>\nstream\n');
      write(stream);
      write('\nendstream');
    } else write(' >>');
    write('\nendobj\n');
  }
  write('%PDF-1.4\n');
  object('/Type /Catalog /Pages 2 0 R');
  object('/Type /Pages /Kids [3 0 R] /Count 1');
  object('/Type /Page /Parent 2 0 R /MediaBox [0 0 576 360] /Resources << /XObject << /Chart 4 0 R >> >> /Contents 5 0 R');
  object('/Type /XObject /Subtype /Image /Width ' + canvas.width + ' /Height ' + canvas.height +
    ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode', jpeg);
  object('', new Blob(['q 576 0 0 360 0 0 cm /Chart Do Q']));
  const start = position;
  write('xref\n0 6\n0000000000 65535 f \n');
  for (const offset of offsets.slice(1)) write(String(offset).padStart(10, '0') + ' 00000 n \n');
  write('trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n');
  return new Blob(parts, { type: 'application/pdf' });
}

export async function downloadChart(app, plot, extension) {
  const width = 800;
  const height = 500;
  const palette = readGenomicsPalette();
  let blob;
  if (extension === 'svg') {
    const { Context } = await import('svgcanvas');
    const ctx = new Context(width, height);
    paintChart(ctx, width, height, plot, palette);
    blob = new Blob([ctx.getSerializedSvg()], { type: 'image/svg+xml' });
  } else {
    const canvas = document.createElement('canvas');
    canvas.width = width * 4;
    canvas.height = height * 4;
    const ctx = canvas.getContext('2d');
    ctx.scale(4, 4);
    paintChart(ctx, width, height, plot, palette);
    blob = await (extension === 'pdf' ? figurePdf(canvas) : canvasToPngBlob(canvas));
  }
  return new File([blob], app + '.' + extension, { type: blob.type });
}
