/** Two-page PDF: selectable text on page one and unlabeled graphics on page two. */
export function testPdf(noisy = false): Buffer {
  const stream = (content: string) =>
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`;
  let seed = 0x23456789;
  const pixels = noisy ? Buffer.alloc(200 * 128 * 3) : Buffer.alloc(0);
  for (let i = 0; i < pixels.length; i++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    pixels[i] = seed & 0xff;
  }
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 216 144] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 216 144] /Resources << ${noisy ? "/XObject << /Noise 8 0 R >>" : ""} >> /Contents 7 0 R >>`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream("BT /F1 16 Tf 20 100 Td (Harmony PDF text fixture.) Tj ET\n"),
    stream(
      noisy
        ? "q 216 0 0 144 0 0 cm /Noise Do Q\n"
        : "0 0 1 rg 0 0 216 144 re f\n1 1 0 rg 53 38 110 68 re f\n",
    ),
  ];
  if (noisy) {
    const ascii = pixels.toString("hex") + ">\n";
    objects.push(
      `<< /Type /XObject /Subtype /Image /Width 200 /Height 128 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${ascii.length} >>\nstream\n${ascii}endstream`,
    );
  }
  let output = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(output);
    output += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = Buffer.byteLength(output);
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets)
    output += `${String(offset).padStart(10, "0")} 00000 n \n`;
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(output);
}
