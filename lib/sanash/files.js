// 📋 Sanash hisoboti: Excel (.xlsx) va PDF.
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { GROUPS } from './report.js';

const when = (ms) => (ms ? new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Tashkent', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).replace(',', '') : '');

// ---- zip ----
const CRC = new Uint32Array(256).map((_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});
const crc32 = (b) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
export function zip(files) {
  const parts = [];
  const dir = [];
  let at = 0;
  for (const [name, text] of files) {
    const raw = Buffer.from(text, 'utf8');
    const data = deflateRawSync(raw);
    const n = Buffer.from(name);
    const h = Buffer.alloc(26);
    h.writeUInt16LE(20, 0);
    h.writeUInt16LE(0x0800, 2);
    h.writeUInt16LE(8, 4);
    h.writeUInt32LE(0x00210000, 6); // 1980-01-01
    h.writeUInt32LE(crc32(raw), 10);
    h.writeUInt32LE(data.length, 14);
    h.writeUInt32LE(raw.length, 18);
    h.writeUInt16LE(n.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), h, n, data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(at, 10);
    dir.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00', 'latin1'), h, tail.subarray(0, 14), n]));
    parts.push(local);
    at += local.length;
  }
  const d = Buffer.concat(dir);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(d.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, d, end]);
}

// ---- xlsx ----
const xe = (s) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const col = (i) => (i >= 26 ? String.fromCharCode(64 + Math.floor(i / 26)) : '') + String.fromCharCode(65 + (i % 26));
// sheets: [{ name, widths, rows: [[...]], head: sarlavha qatori raqami (0 dan) }]
export function xlsx(sheets) {
  const sheet = (s) => {
    const rows = s.rows.map((row, y) => `<row r="${y + 1}">${row.map((v, x) => {
      const ref = `${col(x)}${y + 1}`;
      const st = y === s.head ? 1 : typeof v === 'number' ? 2 : 0;
      if (v === null || v === undefined || v === '') return '';
      return typeof v === 'number' ? `<c r="${ref}" s="${st}"><v>${v}</v></c>` : `<c r="${ref}" s="${st}" t="inlineStr"><is><t xml:space="preserve">${xe(v)}</t></is></c>`;
    }).join('')}</row>`).join('');
    const w = col(s.widths.length - 1);
    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0">${s.head >= 0 ? `<pane ySplit="${s.head + 1}" topLeftCell="A${s.head + 2}" activePane="bottomLeft" state="frozen"/>` : ''}</sheetView></sheetViews><cols>${s.widths.map((n, i) => `<col min="${i + 1}" max="${i + 1}" width="${n}" customWidth="1"/>`).join('')}</cols><sheetData>${rows}</sheetData>${s.head >= 0 ? `<autoFilter ref="A${s.head + 1}:${w}${Math.max(s.rows.length, s.head + 1)}"/>` : ''}</worksheet>`;
  };
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const M = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  return zip([
    ['[Content_Types].xml', `${X}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`],
    ['_rels/.rels', `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${R}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${X}<workbook xmlns="${M}" xmlns:r="${R}"><sheets>${sheets.map((s, i) => `<sheet name="${xe(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${R}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${R}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', `${X}<styleSheet xmlns="${M}"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE5ECFB"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf xfId="0"/><xf xfId="0" fontId="1" fillId="2" applyFont="1" applyFill="1"/><xf xfId="0" numFmtId="3" applyNumberFormat="1"/></cellXfs></styleSheet>`],
    ...sheets.map((s, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheet(s)]),
  ]);
}

// ---- hisobot ----
// d: { sess, rows, totals, foreign, staff: [{ name, items, qty }], costs: bool }
const ORDER = ['kam', 'ortiq', 'topilmadi', 'togri'];
const groupTitle = (d, g) => (g === 'topilmadi' && d.sess.state === 'open' ? 'Hali sanalmagan' : GROUPS[g]);
const byText = (x) => x.by.map((b) => `${b.u}: ${b.q}${b.j ? ` (${b.j}-javon)` : ''}`).join(', ');
const sorted = (rows, g) => rows.filter((x) => x.group === g).sort((a, b) => Math.abs(b.diff) * b.price - Math.abs(a.diff) * a.price || a.name.localeCompare(b.name));
const summary = (d) => ORDER.filter((g) => g !== 'topilmadi' || d.sess.kind === 'toliq').map((g) => [groupTitle(d, g), d.totals[g]]);
const headLines = (d) => [`Sanash: ${d.sess.name}${d.sess.kind === 'sinov' ? ' (sinov)' : ''}`, `Boshlangan: ${when(d.sess.started_at)}`, d.sess.closed_at ? `Yakunlangan: ${when(d.sess.closed_at)}` : 'Hali yakunlanmagan', `Hisobot vaqti: ${when(Date.now())}`];

export function reportXlsx(d) {
  const cols = ['SKU', 'Nomi', 'Kategoriya', 'BITO qoldig\'i', 'Sanaldi', 'Oldin tuzatilgan', 'Farq', 'Narxi', "Farq so'mda", 'Kim sanagan', 'Sanalgan vaqt'];
  const list = (g) => ({
    name: groupTitle(d, g), head: 0, widths: [11, 48, 22, 13, 10, 16, 9, 12, 15, 40, 18],
    rows: [cols, ...sorted(d.rows, g).map((x) => [x.sku, x.name, x.cat, x.exp, x.counted, x.fixed || '', x.diff, x.price, x.diff * x.price, byText(x), when(x.at)])],
  });
  const total = {
    name: 'Xulosa', head: 5, widths: [34, 16, 14, 20, 20],
    rows: [...headLines(d).map((x) => [x]), [], ["Ro'yxat", 'Mahsulot turi', 'Dona', "Sotuv narxida, so'm", ...(d.costs ? ["Tannarxda, so'm"] : [])], ...summary(d).map(([n, t]) => [n, t.n, t.qty, t.sum, ...(d.costs ? [Math.round(t.cost)] : [])]), ["Begona (BITO'da yo'q)", d.foreign.length], [], ['Xodim', 'Yozuvlar', 'Dona'], ...d.staff.map((s) => [s.name, s.items, s.qty])],
  };
  return xlsx([
    total,
    ...ORDER.filter((g) => g !== 'topilmadi' || d.sess.kind === 'toliq').map(list),
    { name: 'Begona', head: 0, widths: [22, 40, 10, 10, 18, 18], rows: [['Shtrix-kod', 'Izoh', 'Soni', 'Javon', 'Kim', 'Vaqt'], ...d.foreign.map((x) => [x.code, x.note, x.qty, x.shelf || '', x.u, when(x.at)])] },
  ]);
}

const num = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
async function pdfDoc(name) {
  const PDF = (await import('pdfkit')).default;
  const font = (f) => fileURLToPath(new URL(`../../assets/fonts/${f}`, import.meta.url));
  const doc = new PDF({ size: 'A4', margin: 36, bufferPages: true, info: { Title: `Sanash: ${name}` } });
  const out = [];
  const end = new Promise((ok, bad) => doc.on('data', (b) => out.push(b)).on('end', () => ok(Buffer.concat(out))).on('error', bad));
  doc.registerFont('r', font('DejaVuSans.ttf')).registerFont('b', font('DejaVuSans-Bold.ttf'));
  const W = doc.page.width - 72;
  const finish = () => {
    doc.font('r').fontSize(8).fillColor('#5b6470');
    const { start, count } = doc.bufferedPageRange();
    for (let i = start; i < start + count; i++) {
      doc.switchToPage(i);
      doc.page.margins.bottom = 0;
      doc.text(`${i + 1} / ${count}`, 36, doc.page.height - 30, { width: W, align: 'center', lineBreak: false });
    }
    doc.end();
    return end;
  };
  return { doc, W, finish };
}

export async function reportPdf(d) {
  const { doc, W, finish } = await pdfDoc(d.sess.name);
  const bottom = () => doc.page.height - 54;
  // cols: [sarlavha, kenglik ulushi, o'ngga?]
  const table = (cols, rows) => {
    const sum = cols.reduce((a, c) => a + c[1], 0);
    const w = cols.map((c) => (c[1] / sum) * W);
    const line = (cells, bold) => {
      doc.font(bold ? 'b' : 'r').fontSize(8);
      const h = Math.max(...cells.map((c, i) => doc.heightOfString(String(c), { width: w[i] - 6 }))) + 6;
      if (doc.y + h > bottom()) {
        doc.addPage();
        if (!bold) line(cols.map((c) => c[0]), true);
        doc.font(bold ? 'b' : 'r').fontSize(8);
      }
      const y = doc.y;
      if (bold) doc.rect(36, y, W, h).fill('#e5ecfb');
      let x = 36;
      doc.fillColor('#17191c');
      cells.forEach((c, i) => {
        doc.text(String(c), x + 3, y + 3, { width: w[i] - 6, align: cols[i][2] ? 'right' : 'left' });
        x += w[i];
      });
      doc.moveTo(36, y + h).lineTo(36 + W, y + h).lineWidth(0.4).strokeColor('#d5d9e0').stroke();
      doc.x = 36;
      doc.y = y + h;
    };
    line(cols.map((c) => c[0]), true);
    for (const row of rows) line(row, false);
  };
  const title = (t) => {
    if (doc.y > bottom() - 70) doc.addPage();
    doc.moveDown(1).font('b').fontSize(11).fillColor('#17191c').text(t, 36).moveDown(0.4);
  };
  const [h1, ...rest] = headLines(d);
  doc.font('b').fontSize(16).text(h1).font('r').fontSize(9).fillColor('#5b6470').text(rest.join('   ·   ')).moveDown(0.8);
  table([["Ro'yxat", 3], ['Mahsulot turi', 1.5, 1], ['Dona', 1.3, 1], ["Sotuv narxida, so'm", 2.2, 1], ...(d.costs ? [["Tannarxda, so'm", 2.2, 1]] : [])], [
    ...summary(d).map(([n, t]) => [n, num(t.n), num(t.qty), num(t.sum), ...(d.costs ? [num(t.cost)] : [])]),
    ["Begona (BITO'da yo'q)", num(d.foreign.length), '', '', ...(d.costs ? [''] : [])],
  ]);
  if (d.staff.length) {
    title('Xodimlar');
    table([['Ism', 3], ['Yozuvlar', 1, 1], ['Dona', 1, 1]], d.staff.map((s) => [s.name, num(s.items), num(s.qty)]));
  }
  for (const g of ['kam', 'ortiq', 'topilmadi']) {
    const list = sorted(d.rows, g);
    if (!list.length) continue;
    title(`${groupTitle(d, g)}: ${list.length} ta`);
    table([['SKU', 1.1], ['Nomi', 4.4], ['BITO', 0.9, 1], ['Sanaldi', 1.1, 1], ['Farq', 0.9, 1], ["So'mda", 1.6, 1], ['Kim', 2]], list.map((x) => [x.sku, x.name, num(x.exp + x.fixed), num(x.counted), (x.diff > 0 ? '+' : '') + num(x.diff), num(Math.abs(x.diff) * x.price), byText(x)]));
  }
  if (d.foreign.length) {
    title(`Begona (BITO'da yo'q): ${d.foreign.length} ta`);
    table([['Shtrix-kod', 2], ['Izoh', 4], ['Soni', 0.8, 1], ['Javon', 0.9, 1], ['Kim', 1.6]], d.foreign.map((x) => [x.code, x.note, num(x.qty), x.shelf || '', x.u]));
  }
  doc.font('r').fontSize(8).fillColor('#5b6470');
  if (d.totals.togri.n) doc.moveDown(1).text("To'g'ri chiqqan mahsulotlar ro'yxati Excel faylda.", 36);
  return finish();
}

// Rasmli PDF: kamomat va sanalmagan (yakunlangach «Topilmadi») mahsulotlar. d.cost: { pid: tannarx }, d.pics: Map pid -> JPEG
export const LOSS = ['kam', 'topilmadi'];
export async function lossPdf(d) {
  const { doc, W, finish } = await pdfDoc(d.sess.name);
  const H = 56;
  const cols = [['Rasm', 54], ['SKU', 58], ['Nomi', 0], ...(d.costs ? [['Tannarxi', 74, 1]] : []), ['Sotuv narxi', 74, 1], ['Soni', 52, 1]];
  cols[2][1] = W - cols.reduce((a, c) => a + c[1], 0);
  const row = (y, cells) => { let x = 36; cells.forEach((c, i) => { c?.(x + 4, cols[i][1] - 8, cols[i][2] ? 'right' : 'left', y); x += cols[i][1]; }); };
  const txt = (t, size = 9, font = 'r', dy = 20) => (x, width, align, y) => doc.font(font).fontSize(size).fillColor('#17191c').text(String(t), x, y + dy, { width, align, height: size + 3, lineBreak: false });
  const head = () => {
    doc.rect(36, doc.y, W, 20).fill('#e5ecfb');
    const y = doc.y;
    row(y, cols.map((c) => txt(c[0], 8, 'b', 5)));
    doc.y = y + 20;
  };
  const [h1, ...rest] = headLines(d);
  doc.font('b').fontSize(16).fillColor('#17191c').text(h1).font('r').fontSize(9).fillColor('#5b6470').text(rest.join('   ·   '));
  for (const g of LOSS) {
    const list = sorted(d.rows, g);
    if (g === 'topilmadi' && d.sess.kind !== 'toliq') continue;
    if (doc.y > doc.page.height - 54 - 130) doc.addPage();
    const n = (x) => Math.abs(x.diff);
    const none = list.filter((x) => !(d.cost[x.pid] > 0)).length;
    doc.moveDown(1).font('b').fontSize(13).fillColor('#17191c').text(`${g === 'kam' ? 'Kamomat' : groupTitle(d, g)}: ${list.length} ta mahsulot, ${num(list.reduce((a, x) => a + n(x), 0))} dona`, 36);
    doc.font('r').fontSize(9).fillColor('#5b6470').text([d.costs && `Jami tannarxda: ${num(list.reduce((a, x) => a + n(x) * (d.cost[x.pid] || 0), 0))} so'm${none ? ` (${none} ta mahsulotning tannarxi yo'q)` : ''}`, `Jami sotuv narxida: ${num(list.reduce((a, x) => a + n(x) * x.price, 0))} so'm`].filter(Boolean).join('   ·   '), 36).moveDown(0.5);
    if (!list.length) continue;
    head();
    for (const x of list) {
      if (doc.y + H > doc.page.height - 54) { doc.addPage(); head(); }
      const y = doc.y, pic = d.pics.get(x.pid);
      row(y, [
        (px) => { if (pic) doc.image(pic, px, y + 5, { fit: [46, 46], align: 'center', valign: 'center' }); else doc.font('r').fontSize(7).fillColor('#5b6470').text(x.img ? 'rasm ochilmadi' : "rasmi yo'q", px, y + 20, { width: 46, align: 'center' }); },
        txt(x.sku, 9, 'b'),
        (px, width) => {
          doc.font('r').fontSize(9).fillColor('#17191c').text(x.name, px, y + 9, { width, height: 24, ellipsis: true });
          doc.fontSize(7.5).fillColor('#5b6470').text(g === 'kam' ? `BITO'da ${num(x.exp + x.fixed)} ta, sanaldi ${num(x.counted)} ta` : `BITO'da ${num(x.now)} ta`, px, y + 39, { width, lineBreak: false });
        },
        ...(d.costs ? [txt(d.cost[x.pid] > 0 ? num(d.cost[x.pid]) : '—')] : []),
        txt(x.price ? num(x.price) : '—'),
        txt(`${num(n(x))} ta`, 11, 'b', 19),
      ]);
      doc.moveTo(36, y + H).lineTo(36 + W, y + H).lineWidth(0.4).strokeColor('#d5d9e0').stroke();
      doc.x = 36;
      doc.y = y + H;
    }
  }
  return finish();
}
