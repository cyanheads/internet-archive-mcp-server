/** @fileoverview tests/helpers/test-pdf.ts — Minimal multi-page PDF fixture builder. */

function escapePdfString(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/**
 * Build a valid multi-page PDF 1.4 buffer with exact xref offsets.
 * Each page entry is an array of lines; `[]` creates an empty (no-text) page.
 */
export function buildTestPdf(pages: readonly (readonly string[])[]): Uint8Array {
  const objects: string[] = ['', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  const pageIds: number[] = [];

  for (const lines of pages) {
    const contentId = objects.length + 1;
    if (lines.length === 0) {
      objects.push('<< /Length 0 >>\nstream\n\nendstream');
    } else {
      const ops = ['BT', '/F1 12 Tf', '72 720 Td', '14 TL'];
      lines.forEach((line, index) => {
        ops.push(
          index === 0 ? `(${escapePdfString(line)}) Tj` : `T* (${escapePdfString(line)}) Tj`,
        );
      });
      ops.push('ET');
      const stream = ops.join('\n');
      objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    }
    const pageId = objects.length + 1;
    pageIds.push(pageId);
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
  }

  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefStart = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(out);
}
