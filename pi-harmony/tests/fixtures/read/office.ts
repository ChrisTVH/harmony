import { storedPackage, testDocx } from "./docx.ts";
import { testPng } from "./png.ts";

const rel =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const sheet = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const slide = "http://schemas.openxmlformats.org/presentationml/2006/main";
const drawing = "http://schemas.openxmlformats.org/drawingml/2006/main";
const manifest = (path: string, mime: string): string =>
  `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/${path}" ContentType="${mime}"/></Types>`;
const relationships = (kind: string, target: string, other = ""): string =>
  `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="r1" Type="${rel}/${kind}" Target="${target}"/>${other}</Relationships>`;

export function officeFixtures(): Array<[string, Buffer | string]> {
  return [
    ["fixture.csv", 'item,total\n"apples, green",42\n'],
    ["fixture.rtf", "{\\rtf1\\ansi\\deff0\\par Local Office fixture.}"],
    [
      "fixture.docx",
      testDocx({
        "word/media/z-preview.png": testPng(),
        "word/_rels/document.xml.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="external" Type="${rel}/image" TargetMode="External" Target="https://example.test/no-read.png"/></Relationships>`,
        "word/media/unsupported.svg": "<svg/>",
      }),
    ],
    [
      "fixture.odt",
      storedPackage({
        mimetype: "application/vnd.oasis.opendocument.text",
        "content.xml":
          '<o:document-content xmlns:o="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:t="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><o:body><o:text><t:tracked-changes><t:changed-region><t:deletion><t:p>Deleted paragraph</t:p></t:deletion></t:changed-region></t:tracked-changes><t:p>ODT<t:s t:c="2"/>body <o:annotation><t:p>Private annotation</t:p></o:annotation>tail</t:p></o:text></o:body></o:document-content>',
        "Pictures/photo.png": testPng(),
      }),
    ],
    [
      "fixture.pptx",
      storedPackage({
        "[Content_Types].xml": manifest(
          "ppt/presentation.xml",
          "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
        ),
        "ppt/presentation.xml": `<p:presentation xmlns:p="${slide}" xmlns:r="${rel}"><p:sldIdLst><p:sldId r:id="r1"/></p:sldIdLst></p:presentation>`,
        "ppt/_rels/presentation.xml.rels": relationships(
          "slide",
          "slides/slide2.xml",
        ),
        "ppt/slides/slide2.xml": `<p:sld xmlns:p="${slide}" xmlns:a="${drawing}"><a:p><a:r><a:t>Slide in declared order</a:t></a:r></a:p></p:sld>`,
        "ppt/slides/slide1.xml": `<p:sld xmlns:p="${slide}" xmlns:a="${drawing}"><a:p><a:r><a:t>Orphan slide</a:t></a:r></a:p></p:sld>`,
        "ppt/media/photo.png": testPng(),
      }),
    ],
    [
      "fixture.xlsx",
      storedPackage({
        "[Content_Types].xml": manifest(
          "xl/workbook.xml",
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
        ),
        "xl/workbook.xml": `<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="Report" r:id="r1"/></sheets></workbook>`,
        "xl/_rels/workbook.xml.rels": relationships(
          "worksheet",
          "/xl/worksheets/sheet2.xml",
          `<Relationship Id="strings" Type="${rel}/sharedStrings" Target="values/strings.xml"/>`,
        ),
        "xl/worksheets/sheet2.xml": `<worksheet xmlns="${sheet}"><sheetData><row r="4"><c r="A4" t="s"><v>0</v></c><c r="C4"><f>2+40</f><v>42</v></c></row></sheetData></worksheet>`,
        "xl/sharedStrings.xml": `<sst xmlns="${sheet}"><si><t>Unused part</t></si></sst>`,
        "xl/values/strings.xml": `<sst xmlns="${sheet}"><si><r><t>Stored</t></r><r><t> value</t></r><rPh><t>Phonetic metadata</t></rPh></si></sst>`,
        "xl/media/photo.png": testPng(),
      }),
    ],
  ];
}
