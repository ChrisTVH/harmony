import { crc32, deflateRawSync } from "node:zlib";

const cases = {
  "[Content_Types].xml": `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
	  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
	  <Default Extension="xml" ContentType="application/xml"/>
	  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
	</Types>`,
  "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
	  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
	</Relationships>`,
  "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
	  <w:p><w:r><w:t>El faro abre los martes.</w:t></w:r></w:p>
	  <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Plazas</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>37</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
	  <w:p><w:r><w:t>Reserva por adelantado 🦀</w:t></w:r></w:p>
	</w:body></w:document>`,
};

/** A DOCX fixture compressed in Node/Bun, independent of the Rust ZIP reader. */
export function testDocx(extra: Record<string, Buffer | string> = {}): Buffer {
  return storedPackage({ ...cases, ...extra });
}

export function storedPackage(parts: Record<string, Buffer | string>): Buffer {
  const entries = Object.entries(parts);
  const local: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [name, xml] of entries) {
    const path = Buffer.from(name);
    const raw = Buffer.from(xml);
    const compressed = deflateRawSync(raw);
    const checksum = crc32(raw);
    const front = Buffer.alloc(30);
    front.writeUInt32LE(0x04034b50);
    front.writeUInt16LE(20, 4);
    front.writeUInt16LE(8, 8);
    front.writeUInt32LE(checksum, 14);
    front.writeUInt32LE(compressed.length, 18);
    front.writeUInt32LE(raw.length, 22);
    front.writeUInt16LE(path.length, 26);
    local.push(front, path, compressed);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(8, 10);
    record.writeUInt32LE(checksum, 16);
    record.writeUInt32LE(compressed.length, 20);
    record.writeUInt32LE(raw.length, 24);
    record.writeUInt16LE(path.length, 28);
    record.writeUInt32LE(offset, 42);
    directory.push(record, path);
    offset += front.length + path.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(
    directory.reduce((total, chunk) => total + chunk.length, 0),
    12,
  );
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...directory, end]);
}
