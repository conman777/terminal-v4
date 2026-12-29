import { it, expect } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { officePreview } from './officePreview';

const pack = files => zipSync(Object.fromEntries(Object.entries(files).map(([path, xml]) => [path, strToU8(xml)])));

it.each(['docx', 'DOCM'])('reads only Word paragraph text from %s', ext => {
  const bytes = pack({
    'word/document.xml': '<w:document xmlns:w="urn:word"><w:p><w:r><w:t>North </w:t><w:t>star</w:t></w:r></w:p><w:p><w:t>Notes</w:t></w:p></w:document>',
    'word/vbaProject.bin': 'ignored',
    'word/_rels/document.xml.rels': '<Relationship Target="https://example.invalid/" TargetMode="External"/>',
  });
  expect(officePreview('report.' + ext, bytes)).toBe('North star\nNotes');
});

it.each(['xlsx', 'xlsm'])('reads named sheets, sparse cells, rich text and cached results in %s', ext => {
  const bytes = pack({
    'xl/workbook.xml': '<workbook xmlns:r="urn:rels"><sheets><sheet name="Sales" r:id="rId5"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId5" Target="worksheets/sheet2.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><r><t>Uni</t></r><r><t>ts</t></r></si></sst>',
    'xl/worksheets/sheet2.xml': '<worksheet><row><c r="A1" t="s"><v>0</v></c><c r="D1"><f>1+2</f><v>3</v></c><c r="E1" t="inlineStr"><is><t>sold</t></is></c></row></worksheet>',
  });
  expect(officePreview('summary.' + ext, bytes)).toBe('Sales\nA1  Units    D1  3    E1  sold');
});

it.each(['pptx', 'pptm'])('uses presentation order in %s, excluding orphan slides', ext => {
  const bytes = pack({
    'ppt/presentation.xml': '<presentation xmlns:r="urn:rels"><sldIdLst><sldId id="256" r:id="first"/></sldIdLst></presentation>',
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="first" Target="slides/slide2.xml"/></Relationships>',
    'ppt/slides/slide2.xml': '<sld><p><t>Agenda</t></p></sld>',
    'ppt/slides/slide1.xml': '<sld><p><t>Ignored</t></p></sld>',
  });
  expect(officePreview('talk.' + ext, bytes)).toBe('Slide 1\nAgenda');
});

it.each(['<!DOCTYPE d><d/>', '<broken>', '<w/>'.repeat(1_000_000)])('rejects unsafe XML or oversized parts %#', xml => {
  expect(() => officePreview('a.docx', pack({ 'word/document.xml': xml }))).toThrow();
});

it('rejects an excessively deep document before expanding its text', () => {
  const xml = '<p>'.repeat(100) + '<t>summary</t>' + '</p>'.repeat(100);
  expect(() => officePreview('report.docx', pack({ 'word/document.xml': xml }))).toThrow();
});

it('limits repeated shared strings even when the archive is small', () => {
  const bytes = pack({
    'xl/workbook.xml': '<workbook xmlns:r="urn:rels"><sheet name="Totals" r:id="1"/></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="1" Target="/xl/worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>' + 'x'.repeat(1000) + '</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><row>' + '<c t="s"><v>0</v></c>'.repeat(1000) + '</row></worksheet>',
  });
  expect(() => officePreview('totals.xlsx', bytes)).toThrow(/limit/);
});
