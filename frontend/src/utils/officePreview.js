import { unzipSync } from 'fflate';

const partNames = {
  doc: /^word\/document\.xml$/,
  xls: /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/sheet\d+\.xml)$/,
  ppt: /^ppt\/(?:presentation\.xml|_rels\/presentation\.xml\.rels|slides\/slide\d+\.xml)$/,
};
const invalid = 'Cannot preview this Office file. It may be damaged, unsupported or password protected.';
const tooLarge = 'Document contents exceed the preview limit. Download the file to read it.';

function readParts(kind, bytes) {
  let entries = 0;
  let remaining = 3 * 1024 * 1024;
  const allowed = new Set();
  // Never extract the entire archive. Ignore media, embedded files and macros.
  return unzipSync(bytes, { filter({ name, size, originalSize }) {
    if (++entries > 4096) throw new Error(tooLarge);
    if (!partNames[kind].test(name)) return false;
    if (allowed.has(name)) throw new Error(invalid);
    allowed.add(name);
    remaining -= Math.max(size, originalSize);
    if (remaining < 0 || allowed.size > 256) throw new Error(tooLarge);
    return true;
  } });
}

function xml(bytes) {
  if (!bytes) throw new Error(invalid);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error(invalid);
  if ((text.match(/</g)?.length || 0) > 120_000) throw new Error(tooLarge);
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error(invalid);
  function checkDepth(node, depth) {
    if (depth > 64) throw new Error(tooLarge);
    for (let child = node.firstElementChild; child; child = child.nextElementSibling) {
      checkDepth(child, depth + 1);
    }
  }
  checkDepth(doc, 0);
  return doc;
}

const elements = (node, tag) => Array.from(node.getElementsByTagNameNS('*', tag));
const runs = node => elements(node, 't').map(t => {
  if (t.firstElementChild) throw new Error(invalid);
  return t.textContent;
}).join('');
const paragraphs = doc => elements(doc, 'p').map(runs).join('\n').trim();

function orderedParts(parts, directory, filename, element) {
  const refs = xml(parts[directory + '/_rels/' + filename + '.rels']);
  const targets = new Map();
  for (const ref of elements(refs, 'Relationship')) {
    if (ref.getAttribute('TargetMode') === 'External') continue;
    const target = ref.getAttribute('Target');
    if (target) targets.set(ref.getAttribute('Id'), target.startsWith('/') ? target.slice(1) : directory + '/' + target);
  }
  const seen = new Set();
  return elements(xml(parts[directory + '/' + filename]), element).map(item => {
    const id = Array.from(item.attributes).find(attr => attr.localName === 'id' && attr.namespaceURI)?.value;
    const path = targets.get(id);
    if (!Object.hasOwn(parts, path) || seen.has(path)) throw new Error(invalid);
    seen.add(path);
    return { name: item.getAttribute('name'), bytes: parts[path] };
  });
}

function spreadsheet(parts) {
  const strings = parts['xl/sharedStrings.xml'];
  const shared = strings ? elements(xml(strings), 'si').map(runs) : [];
  let remaining = 500_000;
  return orderedParts(parts, 'xl', 'workbook.xml', 'sheet').map(({ name, bytes }) => {
    const rows = elements(xml(bytes), 'row').map(row => elements(row, 'c').map(cell => {
      const type = cell.getAttribute('t');
      let value = elements(cell, 'v')[0]?.textContent || '';
      if (type === 's') value = shared[Number(value)] ?? '';
      if (type === 'inlineStr') value = runs(cell);
      if (type === 'b') value = value === '1' ? 'TRUE' : 'FALSE';
      // One shared string may be referenced thousands of times.
      remaining -= value.length;
      if (remaining < 0) throw new Error(tooLarge);
      return value && [cell.getAttribute('r'), value].filter(Boolean).join('  ');
    }).filter(Boolean).join('    '));
    return [name, ...rows].filter(Boolean).join('\n');
  }).join('\n\n');
}

export function officePreview(path, bytes) {
  const kind = path.slice(-4, -1).toLowerCase();
  try {
    const parts = readParts(kind, bytes);
    if (kind === 'doc') return paragraphs(xml(parts['word/document.xml']));
    if (kind === 'xls') return spreadsheet(parts);
    return orderedParts(parts, 'ppt', 'presentation.xml', 'sldId')
      .map(({ bytes }, index) => 'Slide ' + (index + 1) + '\n' + paragraphs(xml(bytes))).join('\n\n');
  } catch (error) {
    throw new Error(error.message === tooLarge ? tooLarge : invalid);
  }
}
