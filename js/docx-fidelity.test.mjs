import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_TARGET_FORMATS,
  convertAnyFile,
  createZipArchive,
  extractTextFromPdfBuffer,
  extractZipEntries,
  formatTargetOptionDisplay,
  parseDocxBuffer,
} from './converter.js';
import {
  buildFaithfulHtmlFromRichModel,
  buildFaithfulPureJsPdfFromRichModel,
  buildHeaderFooterBandHtml,
  buildRichModelVisualHtml,
  computeSafePageSlices,
  countRichModelEmbeddedImages,
  findWhiteGutterInRowScores,
  mapDocFontStack,
  normalizeTypographyForPdf,
  parseDocxRichModel,
  resolveDynamicPageTokens,
  sanitizeDocxXmlForPreview,
} from './docx-fidelity.js';
import {
  buildAuthenticPdfHtml,
  buildMultiSheetHtml,
  buildRichDocxBuffer,
  buildRichModelFromPdfDetailed,
  detectComplexPdfPageLayout,
  parseExcelWorkbookMultiSheet,
  parseHtmlToRichModel,
  parseMarkdownToRichModel,
  parseRtfToRichModel,
} from './format-fidelity.js';
import {
  computeAdaptiveChunkSize,
  formatTransferBytes,
  saveBlobWithProgress,
  verifyHeaderMagicForExt,
} from './download-manager.js';
import { extractTextFromAnyFile } from './plagiarism-engine.js';
import { buildTurnitinPdfBytes } from './plagiarism-report.js';

/**
 * Builds a realistic academic journal .docx archive mimicking the user's attached journal:
 * - Header with journal name + embedded PNG logo
 * - Footer with CC-BY-NC-SA license
 * - Centered title & author with superscript
 * - Bordered multi-paragraph ABSTRAK table positioned RIGHT BELOW authors (before section 1)
 * - Numbered headings via word/numbering.xml ("1. Pendahuluan", "2. Metode")
 * - Mendeley/Word <w:sdt> citation "(Prakoso Aji, 2021)"
 * - Smart quotes (“komunikasi digital”) and en-dash (2020–2025)
 * - References section at the bottom
 */
function buildAcademicJournalDocxBuffer() {
  // Minimal valid 1x1 PNG (67 bytes)
  const pngBytes = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00,
    0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
    0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00,
    0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Default Extension="png" ContentType="image/png"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
  <Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdImg1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>
  <Relationship Id="rIdHdr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
  <Relationship Id="rIdFtr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
</Relationships>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman"/><w:sz w:val="22"/></w:rPr></w:rPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:rPr><w:b/><w:sz w:val="26"/></w:rPr>
  </w:style>
</w:styles>`;

  const numberingXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="decimal"/>
      <w:lvlText w:val="%1."/>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="1">
    <w:abstractNumId w:val="1"/>
  </w:num>
</w:numbering>`;

  const headerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:r><w:t>SJC · Jurnal Ilmu Komunikasi (ISSN 2775-1234)</w:t></w:r></w:p>
</w:hdr>`;

  const footerXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:r><w:t>Open Access · Lisensi CC-BY-NC-SA 4.0</w:t></w:r></w:p>
</w:ftr>`;

  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:jc w:val="center"/></w:pPr>
      <w:r><w:drawing><a:blip r:embed="rIdImg1"/></w:drawing></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Title"/><w:jc w:val="center"/></w:pPr>
      <w:r><w:rPr><w:b/></w:rPr><w:t>Transformasi Ruang Publik Digital di Era Media Sosial</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:jc w:val="center"/></w:pPr>
      <w:r><w:t>Pradnya Putri</w:t></w:r>
      <w:r><w:rPr><w:vertAlign w:val="superscript"/></w:rPr><w:t>1</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc>
          <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>ABSTRAK</w:t></w:r></w:p>
          <w:p><w:r><w:t>Penelitian ini membahas dinamika komunikasi politik digital pada rentang 2020–2025 secara mendalam. Paragraf kedua abstrak ini sangat panjang untuk memastikan isi tabel tidak pernah terpotong menjadi satu baris saja melainkan terbungkus utuh sampai kalimat terakhir abstrak.</w:t></w:r></w:p>
        </w:tc>
      </w:tr>
    </w:tbl>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Pendahuluan</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:jc w:val="both"/></w:pPr>
      <w:r><w:t>Fenomena “komunikasi digital” mendorong aktivisme politik </w:t></w:r>
      <w:sdt>
        <w:sdtContent>
          <w:r><w:t>(Prakoso Aji, 2021)</w:t></w:r>
        </w:sdtContent>
      </w:sdt>
      <w:r><w:t> secara partisipatif di ruang publik.</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Daftar Pustaka</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Prakoso Aji, R. (2021). Ruang Publik dan Demokrasi Digital. Jurnal Komunikasi Nusantara, 12(2), 45–60.</w:t></w:r>
    </w:p>
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  return createZipArchive([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'word/_rels/document.xml.rels', data: docRelsXml },
    { name: 'word/styles.xml', data: stylesXml },
    { name: 'word/numbering.xml', data: numberingXml },
    { name: 'word/header1.xml', data: headerXml },
    { name: 'word/footer1.xml', data: footerXml },
    { name: 'word/document.xml', data: documentXml },
    { name: 'word/media/logo.png', data: pngBytes },
  ]);
}

test('v100: parseDocxRichModel & parseDocxBuffer preserve exact block order, <w:sdt> citations, numbering, headers/footers, logo, and full multi-paragraph ABSTRAK table', async () => {
  const docxBuf = buildAcademicJournalDocxBuffer();
  const model = await parseDocxRichModel(docxBuf, extractZipEntries);

  assert.equal(model.headerLines.some((l) => l.includes('SJC')), true, 'Header text should be extracted');
  assert.equal(model.footerLines.some((l) => l.includes('CC-BY-NC-SA')), true, 'Footer text should be extracted');

  const tableIdx = model.blocks.findIndex((b) => b.type === 'table');
  const introIdx = model.blocks.findIndex((b) => b.plain && b.plain.includes('Pendahuluan'));
  const refIdx = model.blocks.findIndex((b) => b.plain && b.plain.includes('Daftar Pustaka'));

  assert.ok(tableIdx >= 0, 'ABSTRAK table must be preserved');
  assert.ok(introIdx > tableIdx, `ABSTRAK table (idx ${tableIdx}) must remain BEFORE 1. Pendahuluan (idx ${introIdx}), never moved to the end`);
  assert.ok(refIdx > introIdx, 'References section must remain after Pendahuluan');

  // Verify automatic Word numbering from numbering.xml
  assert.equal(model.blocks[introIdx].plain, '1. Pendahuluan');
  assert.equal(model.blocks[refIdx].plain, '2. Daftar Pustaka');

  // Verify <w:sdt> Mendeley/Word citation is preserved completely
  assert.equal(model.plainText.includes('(Prakoso Aji, 2021)'), true, 'Must preserve <w:sdt> citation');

  // Verify ABSTRAK table cell is NOT truncated (both rich cell object and plainRows string matrix)
  const abstrakCell = model.blocks[tableIdx].plainRows[0][0];
  assert.equal(abstrakCell.includes('sampai kalimat terakhir abstrak'), true, 'ABSTRAK cell must not be truncated');

  // Verify embedded PNG logo was resolved
  const hasLogo = model.blocks.some((b) => Array.isArray(b.runs) && b.runs.some((r) => r.type === 'image' && r.src.startsWith('data:image/png;base64,')));
  assert.equal(hasLogo, true, 'Embedded PNG logo must be resolved as data URL');

  // Verify parseDocxBuffer retains backward-compatible { paragraphs, tables } AND rich { blocks, model }
  const parsed = await parseDocxBuffer(docxBuf);
  assert.ok(parsed.paragraphs.length >= 4);
  assert.equal(parsed.tables.length, 1);
  assert.equal(typeof parsed.tables[0][0][0], 'string', 'parsed.tables cells must be strings, never [object Object]');
  assert.equal(parsed.tables[0][0][0].includes('sampai kalimat terakhir abstrak'), true);
  assert.ok(Array.isArray(parsed.blocks) && parsed.blocks.length >= 6);
});

test('v100: DOCX -> PDF and DOCX -> HTML preserve original document content without fake Manifestudio banner/footer or truncated tables', async () => {
  const docxBuf = buildAcademicJournalDocxBuffer();
  const docxFile = new File([docxBuf], 'Jurnal_Pradnya_Putri-JSC.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });

  const pdfRes = await convertAnyFile(docxFile, { targetFormat: 'pdf' });
  assert.equal(pdfRes.verified, true);
  assert.equal(pdfRes.targetFormat, 'PDF');

  const pdfLines = extractTextFromPdfBuffer(await pdfRes.blob.arrayBuffer());
  const pdfJoined = pdfLines.join(' ');

  assert.equal(pdfJoined.includes('Manifestudio Universal File Converter'), false, 'Converted PDF must NOT inject fake Manifestudio footer');
  assert.equal(pdfJoined.includes('Dikonversi dengan Manifestudio'), false, 'Converted PDF must NOT inject fake Manifestudio header banner');
  assert.equal(pdfJoined.includes('(Prakoso Aji, 2021)'), true, 'Converted PDF must keep <w:sdt> citations');
  assert.equal(pdfJoined.includes('1. Pendahuluan'), true, 'Converted PDF must keep section numbering');
  assert.equal(pdfJoined.includes('sampai kalimat terakhir abstrak'), true, 'Converted PDF must wrap full ABSTRAK table without truncating');
  assert.equal(pdfJoined.includes('"komunikasi digital"'), true, 'Converted PDF must normalize smart quotes cleanly');
  assert.equal(pdfJoined.includes('2020-2025'), true, 'Converted PDF must normalize en-dash cleanly');
  assert.equal(pdfJoined.includes('Jurnal Komunikasi Nusantara'), true, 'Converted PDF must keep References section');

  // Order check in extracted PDF text: ABSTRAK appears BEFORE 1. Pendahuluan
  assert.ok(
    pdfJoined.indexOf('ABSTRAK') < pdfJoined.indexOf('1. Pendahuluan'),
    'ABSTRAK table must appear BEFORE 1. Pendahuluan in converted PDF'
  );

  // Faithful HTML check
  const htmlRes = await convertAnyFile(docxFile, { targetFormat: 'html' });
  const htmlText = await htmlRes.blob.text();
  assert.equal(htmlText.includes('data:image/png;base64,'), true, 'HTML output should embed original logo image');
  assert.equal(htmlText.includes('(Prakoso Aji, 2021)'), true, 'HTML output should preserve citations');
  assert.ok(htmlText.indexOf('<table') < htmlText.indexOf('1. Pendahuluan'), 'HTML output should keep table in exact order');
});

test('v100: computeSafePageSlices never slices horizontally through an atomic text line or image box', () => {
  const atomicBoxes = [
    { top: 100, bottom: 130 },
    { top: 985, bottom: 1020 }, // Straddles nominal slice boundary at y=1000!
    { top: 1030, bottom: 1060 },
    { top: 1990, bottom: 2030 }, // Straddles second boundary!
    { top: 2400, bottom: 2440 },
  ];
  const slices = computeSafePageSlices({
    contentStartY: 0,
    contentEndY: 2500,
    usableHeight: 1000,
    atomicBoxes,
  });
  assert.ok(slices.length >= 3);
  for (const s of slices) {
    for (const box of atomicBoxes) {
      const cutsThrough = s.endY > box.top + 1 && s.endY < box.bottom - 1 && s.endY < 2500;
      assert.equal(cutsThrough, false, `Slice endY ${s.endY} must not cut through box [${box.top}, ${box.bottom}]`);
    }
  }
});

test('v100: Plagiarism engine DOCX extraction preserves <w:sdt> citations, order, full tables & smart typography', async () => {
  const docxBuf = buildAcademicJournalDocxBuffer();
  const docxFile = new File([docxBuf], 'Jurnal_Pradnya_Putri-JSC.docx', {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });

  const extracted = await extractTextFromAnyFile(docxFile);
  assert.equal(extracted.fileFormat, 'DOCX');
  assert.equal(extracted.text.includes('(Prakoso Aji, 2021)'), true, 'Plagiarism extracted text must preserve <w:sdt> citation');
  assert.equal(extracted.text.includes('sampai kalimat terakhir abstrak'), true, 'Plagiarism extracted text must preserve full ABSTRAK');
  assert.ok(
    extracted.text.indexOf('ABSTRAK') < extracted.text.indexOf('1. Pendahuluan'),
    'Plagiarism extracted text must keep ABSTRAK before 1. Pendahuluan'
  );
  assert.ok(extracted.originalSource && Array.isArray(extracted.originalSource.pages) && extracted.originalSource.pages.length >= 1);

  const normalized = normalizeTypographyForPdf('“Uji” — 2020–2025…');
  assert.equal(normalized, '"Uji" - 2020-2025...');

  // Verify synchronous Turnitin PDF builder also preserves quotes & dashes cleanly
  const pdfBytes = buildTurnitinPdfBytes({
    submissionId: 'MS-PLG-TEST100',
    fileName: 'Jurnal_Pradnya_Putri-JSC.docx',
    fileFormat: 'DOCX',
    similarityPct: 6,
    internetPct: 6,
    publicationsPct: 0,
    studentPapersPct: 0,
    totalWords: 120,
    eligibleWords: 110,
    totalChars: 800,
    primarySources: [],
    annotatedSentences: [{ text: 'Fenomena “komunikasi digital” pada 2020–2025 (Prakoso Aji, 2021).', matched: false }],
    originalSource: extracted.originalSource,
  });
  const extractedPdfText = extractTextFromPdfBuffer(pdfBytes.buffer).join(' ');
  assert.equal(extractedPdfText.includes('"komunikasi digital"'), true);
  assert.equal(extractedPdfText.includes('(Prakoso Aji, 2021)'), true);
  assert.equal(extractedPdfText.includes('2020-2025'), true);
});

test('v100: formatTargetOptionDisplay produces clean, non-redundant labels with zero garbled arrow or \'n characters across all 30 target formats', () => {
  assert.ok(ALL_TARGET_FORMATS.length >= 25);
  for (const item of ALL_TARGET_FORMATS) {
    const d = formatTargetOptionDisplay(item);
    assert.equal(d.extBadge, `.${item.id.toUpperCase()}`);
    assert.equal(d.name.includes('→'), false, `Name for ${item.id} must not contain →`);
    assert.equal(d.name.includes("'n"), false, `Name for ${item.id} must not contain 'n`);
    assert.equal(d.desc.includes('→'), false, `Desc for ${item.id} must not contain →`);
    assert.equal(d.name.includes(`(.${item.id})`), false, `Name for ${item.id} must not duplicate (.${item.id})`);
    assert.ok(d.name.length > 0 && d.desc.length > 0 && d.group.length > 0);
  }
});

test('v101: <w:titlePg/> first-page logo + banner shape, default pages 2+ headers/footers, and live PAGE/NUMPAGES resolution', async () => {
  const pngBytes = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02,
    0x08, 0x02, 0x00, 0x00, 0x00, 0xfd, 0xd4, 0x9a, 0x73, 0x00, 0x00, 0x00,
    0x0e, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
    0x02, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00,
    0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);

  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdHdrFirst" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>
  <Relationship Id="rIdHdrDef" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header2.xml"/>
  <Relationship Id="rIdFtrFirst" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>
  <Relationship Id="rIdFtrDef" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer2.xml"/>
</Relationships>`;

  const hdr1RelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>
</Relationships>`;

  const hdr1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">
  <w:p>
    <w:r><w:drawing><a:blip r:embed="rIdLogo"/></w:drawing></w:r>
    <w:r>
      <mc:AlternateContent>
        <mc:Choice Requires="wps">
          <w:drawing>
            <wps:wsp>
              <wps:spPr><a:solidFill><a:srgbClr val="D9D9D9"/></a:solidFill></wps:spPr>
              <wps:txbx><w:txbxContent><w:p><w:r><w:t>JURNAL STUDI KOMUNIKASI — FIRST BANNER</w:t></w:r></w:p></w:txbxContent></wps:txbx>
            </wps:wsp>
          </w:drawing>
        </mc:Choice>
        <mc:Fallback><w:pict/></mc:Fallback>
      </mc:AlternateContent>
    </w:r>
  </w:p>
</w:hdr>`;

  const hdr2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:r><w:t>Running Header Jurnal — Halaman </w:t></w:r>
    <w:r><w:fldChar w:fldCharType="begin"/></w:r>
    <w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>
    <w:r><w:fldChar w:fldCharType="separate"/></w:r>
    <w:r><w:t>99</w:t></w:r>
    <w:r><w:fldChar w:fldCharType="end"/></w:r>
    <w:r><w:t> dari </w:t></w:r>
    <w:fldSimple w:instr=" NUMPAGES "><w:r><w:t>99</w:t></w:r></w:fldSimple>
  </w:p>
</w:hdr>`;

  const ftr1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:r><w:t>First Page Footer · Hal </w:t></w:r><w:fldSimple w:instr="PAGE"><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>
</w:ftr>`;

  const ftr2Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p><w:r><w:t>OPEN ACCESS · CC-BY-NC-SA · Hal </w:t></w:r><w:fldSimple w:instr="PAGE"><w:r><w:t>99</w:t></w:r></w:fldSimple></w:p>
</w:ftr>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Garamond" w:hAnsi="Garamond"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
</w:styles>`;

  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    <w:p><w:r><w:t>Isi halaman pertama dokumen jurnal akademik.</w:t></w:r></w:p>
    <w:p><w:r><w:br w:type="page"/></w:r><w:r><w:t>Isi halaman kedua dokumen jurnal akademik.</w:t></w:r></w:p>
    <w:p><w:r><w:br w:type="page"/></w:r><w:r><w:t>Isi halaman ketiga dokumen jurnal akademik.</w:t></w:r></w:p>
    <w:sectPr>
      <w:titlePg/>
      <w:headerReference w:type="first" r:id="rIdHdrFirst"/>
      <w:headerReference w:type="default" r:id="rIdHdrDef"/>
      <w:footerReference w:type="first" r:id="rIdFtrFirst"/>
      <w:footerReference w:type="default" r:id="rIdFtrDef"/>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const docxBuf = createZipArchive([
    { name: 'word/_rels/document.xml.rels', data: docRelsXml },
    { name: 'word/_rels/header1.xml.rels', data: hdr1RelsXml },
    { name: 'word/styles.xml', data: stylesXml },
    { name: 'word/header1.xml', data: hdr1Xml },
    { name: 'word/header2.xml', data: hdr2Xml },
    { name: 'word/footer1.xml', data: ftr1Xml },
    { name: 'word/footer2.xml', data: ftr2Xml },
    { name: 'word/document.xml', data: docXml },
    { name: 'word/media/logo.png', data: pngBytes },
  ]);

  const model = await parseDocxRichModel(docxBuf, extractZipEntries);
  assert.equal(model.sectionMeta.hasTitlePg, true);
  assert.equal(model.defaultFont, 'Garamond');
  assert.ok(model.sectionMeta.headerByType.first, 'First-page header must be parsed');
  assert.ok(model.sectionMeta.headerByType.default, 'Default header must be parsed');
  assert.equal(
    model.sectionMeta.headerByType.first.images.some((r) => r.type === 'image' && r.src.startsWith('data:image/png;base64,')),
    true,
    'First-page header logo PNG must be resolved'
  );
  assert.equal(
    model.sectionMeta.headerByType.first.images.some((r) => r.type === 'shape' && r.fill === '#D9D9D9'),
    true,
    'First-page header DrawingML gray banner shape must be captured'
  );
  assert.equal(
    model.sectionMeta.headerByType.default.text.includes('{{PAGE}}') &&
      model.sectionMeta.headerByType.default.text.includes('{{NUMPAGES}}'),
    true,
    'Stale cached PAGE/NUMPAGES numbers (99) must be replaced with dynamic tokens'
  );
  assert.equal(resolveDynamicPageTokens('Halaman {{PAGE}} dari {{NUMPAGES}}', 2, 3), 'Halaman 2 dari 3');

  const bandHtml = buildHeaderFooterBandHtml(model.sectionMeta.headerByType.first, { pageNum: 1, totalPages: 3 });
  assert.equal(bandHtml.includes('data:image/png;base64,'), true);
  assert.equal(bandHtml.includes('#D9D9D9'), true);
  assert.equal(bandHtml.includes('FIRST BANNER'), true);

  // Pure-JS PDF must stamp live page numbers (2 dari 3, 3 dari 3) — NEVER stale 99!
  const pdfBuf = buildFaithfulPureJsPdfFromRichModel(model);
  const pdfText = extractTextFromPdfBuffer(pdfBuf).join(' ');
  assert.equal(pdfText.includes('Halaman 2 dari 3'), true, `Expected live "Halaman 2 dari 3" in PDF text: ${pdfText}`);
  assert.equal(pdfText.includes('Halaman 3 dari 3'), true, 'Expected live "Halaman 3 dari 3" in PDF text');
  assert.equal(pdfText.includes('Halaman 99'), false, 'Stale Word cached page number 99 must never appear');
  assert.equal(pdfText.includes('OPEN ACCESS'), true, 'Default pages 2+ footer must appear');
});

test('v101: mapDocFontStack maps Word serif/sans/mono fonts to metric-compatible webfont stacks', () => {
  assert.equal(mapDocFontStack('Garamond').includes('EB Garamond'), true);
  assert.equal(mapDocFontStack('Times New Roman').includes('Tinos'), true);
  assert.equal(mapDocFontStack('Cambria').includes('Caladea'), true);
  assert.equal(mapDocFontStack('Calibri').includes('Carlito'), true);
  assert.equal(mapDocFontStack('Arial').includes('Arimo'), true);
  assert.equal(mapDocFontStack('Courier New').includes('Cousine'), true);
});

test('v101: findWhiteGutterInRowScores snaps away from inked text rows to a clean whitespace gutter', () => {
  // Rows 0..19: text band at 0..7 (ink=0.25), clean white gutter at 8..11 (ink=0), text band at 12..19 (ink=0.30)
  const scores = [
    0.25, 0.25, 0.25, 0.25, 0.25, 0.25, 0.25, 0.25,
    0, 0, 0, 0,
    0.3, 0.3, 0.3, 0.3, 0.3, 0.3, 0.3, 0.3,
  ];
  const cut = findWhiteGutterInRowScores(scores, 15, { minIdx: 4, maxIdx: 19, threshold: 0.002 });
  assert.ok(cut >= 8 && cut <= 11, `Expected cut in whitespace gutter [8..11], got ${cut}`);
});

test('v101: Universal multi-format conversions preserve real content without rebuilding (passthrough, Image->DOCX, MD, RTF, HTML, Multi-Sheet XLSX, PDF->DOCX/HTML)', async () => {
  // 1. Universal same-format passthrough (HTML->HTML, MD->MD, PDF->PDF)
  const htmlBytes = new TextEncoder().encode('<!DOCTYPE html><html><body><h1>Original</h1></body></html>');
  const htmlPass = await convertAnyFile(new File([htmlBytes], 'asli.html', { type: 'text/html' }), { targetFormat: 'html' });
  assert.deepEqual(new Uint8Array(await htmlPass.blob.arrayBuffer()), htmlBytes);

  // 2. Image -> DOCX embeds real PNG inside word/media/
  const tinyPng = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02,
    0x08, 0x02, 0x00, 0x00, 0x00, 0xfd, 0xd4, 0x9a, 0x73, 0x00, 0x00, 0x00,
    0x0e, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
    0x02, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00,
    0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
  const imgToDocx = await convertAnyFile(new File([tinyPng], 'diagram.png', { type: 'image/png' }), { targetFormat: 'docx' });
  assert.equal(imgToDocx.verified, true);
  const imgDocxEntries = await extractZipEntries(await imgToDocx.blob.arrayBuffer());
  assert.equal([...imgDocxEntries.keys()].some((k) => k.startsWith('word/media/image')), true, 'Image->DOCX must embed media binary');

  // 3. Markdown -> DOCX & HTML preserves heading, bold/italic, and table
  const mdSrc = '# Laporan Utama\n\nIni **teks tebal** dan *miring*.\n\n| Nama | Nilai |\n|---|---|\n| Alpha | 98 |\n';
  const mdModel = parseMarkdownToRichModel(mdSrc);
  assert.equal(mdModel.blocks.some((b) => b.type === 'heading' && b.plain === 'Laporan Utama'), true);
  assert.equal(mdModel.tables.length, 1);
  const mdToDocx = await convertAnyFile(new File([mdSrc], 'laporan.md', { type: 'text/markdown' }), { targetFormat: 'docx' });
  assert.equal(mdToDocx.verified, true);
  const mdParsedBack = await parseDocxRichModel(await mdToDocx.blob.arrayBuffer(), extractZipEntries);
  assert.equal(mdParsedBack.plainText.includes('Laporan Utama'), true);
  assert.equal(mdParsedBack.tables.length, 1);

  // 4. RTF -> DOCX preserves formatting & centered text
  const rtfSrc = '{\\rtf1\\ansi{\\b\\qc Judul Dokumen RTF}\\par Paragraf isi {\\i miring} lengkap.}';
  const rtfModel = parseRtfToRichModel(rtfSrc);
  assert.equal(rtfModel.blocks[0].align, 'center');
  assert.equal(rtfModel.blocks[0].runs.some((r) => r.bold), true);
  const rtfToDocx = await convertAnyFile(new File([rtfSrc], 'surat.rtf', { type: 'application/rtf' }), { targetFormat: 'docx' });
  assert.equal(rtfToDocx.verified, true);

  // 5. HTML -> DOCX preserves headings, table & inline emphasis
  const htmlSrc = '<!DOCTYPE html><html><body><h1>Invoice #101</h1><p>Status: <strong>Lunas</strong></p><table><tr><th>Item</th><th>Harga</th></tr><tr><td>Server</td><td>Rp500.000</td></tr></table></body></html>';
  const htmlModel = parseHtmlToRichModel(htmlSrc);
  assert.equal(htmlModel.tables.length, 1);
  const htmlToDocx = await convertAnyFile(new File([htmlSrc], 'invoice.html', { type: 'text/html' }), { targetFormat: 'docx' });
  const htmlDocxParsed = await parseDocxRichModel(await htmlToDocx.blob.arrayBuffer(), extractZipEntries);
  assert.equal(htmlDocxParsed.plainText.includes('Invoice #101'), true);
  assert.equal(htmlDocxParsed.tables.length, 1);

  // 6. Multi-sheet XLSX parser + HTML builder
  const xlsxBuf = createZipArchive([
    {
      name: 'xl/workbook.xml',
      data: '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Ringkasan" sheetId="1" r:id="rId1"/><sheet name="Detail" sheetId="2" r:id="rId2"/></sheets></workbook>',
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
    },
    { name: 'xl/worksheets/sheet1.xml', data: '<worksheet><sheetData><row><c t="inlineStr"><is><t>Bulan</t></is></c><c t="inlineStr"><is><t>Total</t></is></c></row><row><c t="inlineStr"><is><t>Januari</t></is></c><c><v>150</v></c></row></sheetData></worksheet>' },
    { name: 'xl/worksheets/sheet2.xml', data: '<worksheet><sheetData><row><c t="inlineStr"><is><t>Kode</t></is></c><c t="inlineStr"><is><t>Keterangan</t></is></c></row><row><c t="inlineStr"><is><t>A01</t></is></c><c t="inlineStr"><is><t>Aktif</t></is></c></row></sheetData></worksheet>' },
  ]);
  const sheets = await parseExcelWorkbookMultiSheet(xlsxBuf, extractZipEntries);
  assert.equal(sheets.length, 2);
  assert.equal(sheets[0].name, 'Ringkasan');
  assert.equal(sheets[1].name, 'Detail');
  const multiHtml = buildMultiSheetHtml(sheets, 'Laporan.xlsx');
  assert.equal(multiHtml.includes('Ringkasan') && multiHtml.includes('Detail'), true);

  // 7. PDF detailed model + authentic PDF HTML (defensively unwrapping object shapes too)
  const pdfModel = buildRichModelFromPdfDetailed({
    pagesLayout: [
      {
        pageNumber: 1,
        widthPt: 595,
        heightPt: 842,
        spans: [
          { text: 'JUDUL LAPORAN', x: 0.35, y: 0.1, w: 0.3, h: 0.024 },
          { text: 'Paragraf pertama dari dokumen PDF asli.', x: 0.12, y: 0.18, w: 0.7, h: 0.014 },
        ],
      },
    ],
  });
  assert.ok(pdfModel.blocks.length >= 2);
  const authPdfHtml = buildAuthenticPdfHtml(
    { pages: [{ pageNumber: 1, widthPx: 794, heightPx: 1122, imageDataUrl: 'data:image/jpeg;base64,AA==' }] },
    { pagesLayout: [{ pageNumber: 1, spans: [{ text: 'JUDUL', x: 0.1, y: 0.1, w: 0.2, h: 0.02 }] }] },
    'Sample.pdf'
  );
  assert.equal(authPdfHtml.includes('data:image/jpeg;base64,AA==') && authPdfHtml.includes('JUDUL'), true);
});

test('v111: 2-column CV DOCX preserves borderless navy sidebar, circular profile photo, DrawingML textbox, nested skills table, colspan/rowspan & exact widths', async () => {
  const pngBytes = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0x04,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x26, 0x93, 0x09, 0x29, 0x00, 0x00, 0x00,
    0x12, 0x49, 0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0x60, 0xc0, 0x0f, 0x00,
    0x00, 0x01, 0x00, 0x01, 0x00, 0x18, 0xdd, 0x8d, 0xb0, 0x00, 0x00, 0x00,
    0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);

  const docRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdPhoto" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/photo.png"/>
</Relationships>`;

  const cvDocXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"
  xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">
  <w:body>
    <w:tbl>
      <w:tblPr>
        <w:tblBorders>
          <w:top w:val="none"/><w:left w:val="none"/><w:bottom w:val="none"/>
          <w:right w:val="none"/><w:insideH w:val="none"/><w:insideV w:val="none"/>
        </w:tblBorders>
      </w:tblPr>
      <w:tblGrid>
        <w:gridCol w:w="3600"/>
        <w:gridCol w:w="7800"/>
      </w:tblGrid>
      <w:tr>
        <w:tc>
          <w:tcPr>
            <w:tcW w:w="3600" w:type="dxa"/>
            <w:shd w:val="clear" w:fill="1E3A5F"/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:jc w:val="center"/></w:pPr>
            <w:r>
              <w:drawing>
                <wp:inline>
                  <wp:extent cx="914400" cy="914400"/>
                  <a:graphic><a:graphicData><pic:pic>
                    <pic:blipFill><a:blip r:embed="rIdPhoto"/></pic:blipFill>
                    <pic:spPr><a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom></pic:spPr>
                  </pic:pic></a:graphicData></a:graphic>
                </wp:inline>
              </w:drawing>
            </w:r>
          </w:p>
          <w:p><w:r><w:rPr><w:b/><w:color w:val="FFFFFF"/><w:sz w:val="28"/></w:rPr><w:t>RINA KUSUMA</w:t></w:r></w:p>
          <w:p><w:r><w:rPr><w:color w:val="E2E8F0"/></w:rPr><w:t>Senior Product Designer</w:t></w:r></w:p>
        </w:tc>
        <w:tc>
          <w:tcPr><w:tcW w:w="7800" w:type="dxa"/></w:tcPr>
          <w:p>
            <w:pPr><w:pBdr><w:bottom w:val="single" w:sz="12" w:color="1E3A5F"/></w:pBdr></w:pPr>
            <w:r><w:rPr><w:b/><w:color w:val="1E3A5F"/><w:sz w:val="26"/></w:rPr><w:t>RINGKASAN PROFIL</w:t></w:r>
          </w:p>
          <w:p>
            <w:r>
              <w:drawing>
                <wps:wsp>
                  <wps:spPr><a:solidFill><a:srgbClr val="F8FAFC"/></a:solidFill></wps:spPr>
                  <wps:txbx>
                    <w:txbxContent>
                      <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>KOTAK TEKS PRESTASI: Juara 1 Desain UI Nasional 2025</w:t></w:r></w:p>
                    </w:txbxContent>
                  </wps:txbx>
                </wps:wsp>
              </w:drawing>
            </w:r>
          </w:p>
          <w:tbl>
            <w:tblPr>
              <w:tblBorders>
                <w:top w:val="single" w:sz="4" w:color="CBD5E1"/>
                <w:bottom w:val="single" w:sz="4" w:color="CBD5E1"/>
                <w:insideH w:val="single" w:sz="4" w:color="CBD5E1"/>
              </w:tblBorders>
            </w:tblPr>
            <w:tr>
              <w:tc><w:tcPr><w:gridSpan w:val="2"/><w:shd w:val="clear" w:fill="EEF2FF"/></w:tcPr><w:p><w:r><w:rPr><w:b/></w:rPr><w:t>KEAHLIAN UTAMA</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>Design</w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Figma &amp; Design Systems</w:t></w:r></w:p></w:tc>
            </w:tr>
            <w:tr>
              <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p><w:r><w:t></w:t></w:r></w:p></w:tc>
              <w:tc><w:p><w:r><w:t>Prototyping &amp; UX Research</w:t></w:r></w:p></w:tc>
            </w:tr>
          </w:tbl>
        </w:tc>
      </w:tr>
    </w:tbl>
    <w:sectPr>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  const cvBuf = createZipArchive([
    { name: 'word/_rels/document.xml.rels', data: docRelsXml },
    { name: 'word/document.xml', data: cvDocXml },
    { name: 'word/media/photo.png', data: pngBytes },
  ]);

  const model = await parseDocxRichModel(cvBuf, extractZipEntries);
  assert.equal(model.margins.left, 0, 'Full-bleed CV margin 0 must be respected');
  assert.equal(countRichModelEmbeddedImages(model), 1, 'Embedded profile photo inside CV table cell must be counted');

  const outerTbl = model.blocks.find((b) => b.type === 'table');
  assert.ok(outerTbl, 'Outer 2-column CV layout table must exist');
  assert.equal(outerTbl.hasBorder, false, 'Outer CV layout table must remain borderless');
  assert.ok(Array.isArray(outerTbl.colWidthsPct) && outerTbl.colWidthsPct.length === 2);
  assert.ok(outerTbl.colWidthsPct[0] > 28 && outerTbl.colWidthsPct[0] < 36, `Left sidebar width pct expected ~31.6%, got ${outerTbl.colWidthsPct[0]}`);

  const rightCell = outerTbl.rows[0][1];
  const nestedTbl = rightCell.blocks.find((b) => b.type === 'table');
  assert.ok(nestedTbl, 'Nested skills table inside right CV cell must be preserved');
  assert.equal(nestedTbl.hasBorder, true, 'Nested bordered skills table must keep borders');
  assert.equal(nestedTbl.rows[0][0].colSpan, 2, 'gridSpan=2 must map to colSpan=2');
  assert.equal(nestedTbl.rows[1][0].rowSpan, 2, 'vMerge restart+continue must map to rowSpan=2');
  assert.equal(nestedTbl.rows[2][0].mergedAway, true, 'vMerge continuation cell must be marked mergedAway');

  assert.equal(model.plainText.includes('KOTAK TEKS PRESTASI: Juara 1 Desain UI Nasional 2025'), true, 'DrawingML textbox text inside CV cell must be preserved');
  assert.equal(model.plainText.includes('Figma & Design Systems'), true, 'Nested table text must be preserved');

  const visualHtml = buildRichModelVisualHtml(model, 'Arial, sans-serif');
  assert.equal(visualHtml.includes('#1E3A5F'), true, 'Visual HTML must preserve navy sidebar shading');
  assert.equal(visualHtml.includes('border:none'), true, 'Visual HTML must keep outer CV table borderless');
  assert.equal(visualHtml.includes('border-radius:50%'), true, 'Ellipse profile photo must render circular');
  assert.equal(visualHtml.includes('colspan="2"'), true, 'Visual HTML must render colspan="2"');
  assert.equal(visualHtml.includes('rowspan="2"'), true, 'Visual HTML must render rowspan="2"');
  assert.equal(visualHtml.includes('KOTAK TEKS PRESTASI'), true, 'Visual HTML must render textbox content');

  // Verify sanitizeDocxXmlForPreview NEVER drops textbox content even when neutralizeShapes=true
  const sanitizedRes = sanitizeDocxXmlForPreview(cvDocXml, { neutralizeShapes: true });
  const sanitizedXml = typeof sanitizedRes === 'string' ? sanitizedRes : sanitizedRes.xml;
  assert.equal(sanitizedXml.includes('KOTAK TEKS PRESTASI'), true, 'neutralizeShapes must unwrap textbox text instead of deleting it');
  assert.equal(sanitizedXml.includes('rIdPhoto'), true, 'neutralizeShapes must never delete <pic:pic> images');
});

test('v111: PDF -> DOCX detects 2-column & graphic CV PDFs and preserves full visual layout edge-to-edge', async () => {
  const twoColCvPage = {
    pageNumber: 1,
    widthPt: 595.28,
    heightPt: 841.89,
    imageOpCount: 1,
    hasVisualGraphics: true,
    text: 'RINA KUSUMA Senior Product Designer',
    spans: [
      { text: 'KONTAK', x: 0.05, y: 0.15, w: 0.12, h: 0.015 },
      { text: 'PENGALAMAN', x: 0.4, y: 0.15, w: 0.2, h: 0.015 },
      { text: 'Jakarta', x: 0.05, y: 0.2, w: 0.1, h: 0.014 },
      { text: 'Lead', x: 0.4, y: 0.2, w: 0.08, h: 0.014 },
      { text: 'Skills', x: 0.05, y: 0.25, w: 0.1, h: 0.014 },
      { text: 'Designer', x: 0.4, y: 0.25, w: 0.14, h: 0.014 },
    ],
  };
  assert.equal(detectComplexPdfPageLayout(twoColCvPage), true, 'Graphic 2-column CV PDF must be detected as complex visual layout');

  // Also test pure multi-column detection even without imageOpCount
  const pureTwoCol = { ...twoColCvPage, imageOpCount: 0, hasVisualGraphics: false };
  assert.equal(detectComplexPdfPageLayout(pureTwoCol), true, '2-column text layout with central gutter must be detected');

  const simpleProsePage = {
    pageNumber: 1,
    widthPt: 595.28,
    heightPt: 841.89,
    imageOpCount: 0,
    hasVisualGraphics: false,
    spans: [
      { text: 'Paragraf', x: 0.1, y: 0.12, w: 0.12, h: 0.014 },
      { text: 'tunggal', x: 0.23, y: 0.12, w: 0.1, h: 0.014 },
      { text: 'sederhana', x: 0.34, y: 0.12, w: 0.14, h: 0.014 },
      { text: 'yang', x: 0.49, y: 0.12, w: 0.06, h: 0.014 },
    ],
  };
  assert.equal(detectComplexPdfPageLayout(simpleProsePage), false, 'Simple single-column prose PDF should remain editable text');

  const tinyPngDataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAADklEQVR42mP4z8AAAgAFAAENCi20AAAAAElFTkSuQmCC';
  const model = buildRichModelFromPdfDetailed([twoColCvPage], [
    { pageNumber: 1, widthPt: 595.28, heightPt: 841.89, imageDataUrl: tinyPngDataUrl },
  ]);
  assert.equal(model.preservedVisualPagesCount, 1);
  assert.equal(model.margins.left, 0, 'Full-page visual PDF->DOCX must use 0 margins');
  assert.equal(model.blocks[0].type, 'image');
  assert.equal(model.blocks[0].fullPage, true);

  const docxBuf = buildRichDocxBuffer(model, createZipArchive);
  const entries = await extractZipEntries(docxBuf);
  assert.equal([...entries.keys()].some((k) => k.startsWith('word/media/image1.')), true, 'Visual PDF->DOCX must embed page image');
  const docXmlStr = new TextDecoder().decode(entries.get('word/document.xml'));
  assert.equal(docXmlStr.includes('w:left="0"'), true, 'Generated DOCX must preserve 0 left margin for edge-to-edge visual page');
});

test('v111: download-manager verifies magic bytes, streams chunks via File System Access API & fallback, and handles cancel/empty safely', async () => {
  assert.equal(computeAdaptiveChunkSize(512 * 1024), 64 * 1024);
  assert.equal(computeAdaptiveChunkSize(200 * 1024 * 1024), 2 * 1024 * 1024);
  assert.equal(computeAdaptiveChunkSize(300 * 1024 * 1024), 4 * 1024 * 1024);
  assert.equal(formatTransferBytes(2.5 * 1024 * 1024), '2.50 MB');

  assert.equal(verifyHeaderMagicForExt(new Uint8Array([0x25, 0x50, 0x44, 0x46]), 'report.pdf').valid, true);
  assert.equal(verifyHeaderMagicForExt(new Uint8Array([0x00, 0x00, 0x00, 0x00]), 'report.pdf').valid, false);
  assert.equal(verifyHeaderMagicForExt(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), 'cv.docx').valid, true);

  // Reject empty blob
  await assert.rejects(() => saveBlobWithProgress(new Blob([]), 'empty.pdf'), /kosong/i);

  // Test File System Access API chunked stream writer
  const pdfPayload = new Uint8Array(200 * 1024);
  pdfPayload.set([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34], 0);
  const writtenChunks = [];
  let closed = false;
  const progressEvents = [];
  const origPicker = globalThis.showSaveFilePicker;
  const origWindow = globalThis.window;
  try {
    globalThis.window = {
      showSaveFilePicker: async () => ({
        createWritable: async () => ({
          write: async (chunk) => {
            writtenChunks.push(chunk.byteLength);
          },
          close: async () => {
            closed = true;
          },
          abort: async () => {},
        }),
      }),
    };
    const res = await saveBlobWithProgress(new Blob([pdfPayload], { type: 'application/pdf' }), 'cv-asli.pdf', {
      onProgress: (p) => progressEvents.push(p),
    });
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'filesystem-stream');
    assert.equal(res.writtenBytes, pdfPayload.byteLength);
    assert.equal(closed, true);
    assert.ok(writtenChunks.length >= 3, `Expected multi-chunk stream write, got ${writtenChunks.length} chunks`);
    assert.equal(progressEvents[progressEvents.length - 1].percent, 100);

    // Test user Cancel (AbortError)
    globalThis.window = {
      showSaveFilePicker: async () => {
        const err = new Error('User cancelled');
        err.name = 'AbortError';
        throw err;
      },
    };
    const cancelRes = await saveBlobWithProgress(new Blob([pdfPayload], { type: 'application/pdf' }), 'cv-asli.pdf');
    assert.equal(cancelRes.cancelled, true);

    // Test verified-blob-stream fallback (browsers without showSaveFilePicker)
    globalThis.window = {};
    let dispatchedBlobSize = 0;
    const fbProgress = [];
    const fbRes = await saveBlobWithProgress(new Blob([pdfPayload], { type: 'application/pdf' }), 'cv-asli.pdf', {
      delayFn: async () => {},
      triggerAnchorDownload: async (b) => {
        dispatchedBlobSize = b.size;
      },
      onProgress: (p) => fbProgress.push(p),
    });
    assert.equal(fbRes.ok, true);
    assert.equal(fbRes.mode, 'verified-blob-stream');
    assert.equal(fbRes.writtenBytes, pdfPayload.byteLength);
    assert.equal(dispatchedBlobSize, pdfPayload.byteLength);
    assert.equal(fbProgress[fbProgress.length - 1].percent, 100);
  } finally {
    if (origWindow === undefined) delete globalThis.window;
    else globalThis.window = origWindow;
    if (origPicker !== undefined) globalThis.showSaveFilePicker = origPicker;
  }
});


