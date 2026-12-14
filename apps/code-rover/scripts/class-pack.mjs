import PptxGenJS from 'pptxgenjs';
import QR from 'qrcode-generator';
import { topic } from '../src/study-bank.js';
import { diagnostic, story } from '../src/voyage-data.js';
import { labWeeks } from '../src/workshops.js';

// Native, editable slides. No macros, credentials, student data or external images.
export async function classPack(filename) {
  const deck = new PptxGenJS();
  deck.layout = 'LAYOUT_WIDE';
  deck.author = 'ENGG1001 · Code Rover';
  deck.title = 'Homeward · ENGG1001';
  const navy = '10203B',
    sky = 'B5DCF0',
    ink = 'F5F6E1',
    mint = '5EEAC1',
    gold = 'FFC064',
    panel = '203858';
  const base = 'https://engg1001.sciget.org/';
  for (const [i, [name, speaker, prompt, choice, other]] of story.entries()) {
    const w = i + 1,
      slide = deck.addSlide(),
      q = diagnostic(w);
    slide.background = { color: navy };
    const text = (str, x, y, width, height, size, over = {}) =>
      slide.addText(str, {
        x,
        y,
        w: width,
        h: height,
        color: ink,
        fontSize: size,
        fontFace: 'Aptos',
        margin: 0,
        align: 'left',
        valign: 'middle',
        fit: 'shrink',
        breakLine: false,
        ...over,
      });
    const rect = (x, y, width, height, color) =>
      slide.addShape(deck.ShapeType.rect, {
        x,
        y,
        w: width,
        h: height,
        line: { transparency: 100 },
        fill: { color },
      });
    const link = (route) => base + '?week=' + w + '&' + route;
    const btn = (label, route, x, width, color) =>
      text(label, x, 6.28, width, 0.66, 15, {
        bold: true,
        align: 'center',
        color: navy,
        fill: { color },
        hyperlink: { url: link(route), tooltip: 'Open ' + label },
      });
    rect(0.6, 0.45, 0.13, 0.33, mint);
    text('CODE ROVER    /    ENGG1001     •     HOMEWARD', 0.89, 0.43, 7, 0.38, 14, {
      bold: true,
      charSpacing: 2,
      color: mint,
    });
    text('WEEK  ' + String(w).padStart(2, '0') + '  /  14', 10.1, 0.43, 2.6, 0.38, 15, {
      align: 'right',
      color: sky,
      bold: true,
    });
    text(topic(w), 0.6, 0.95, 12.1, 0.87, 40, { bold: true });
    for (let k = 0; k < 14; k++) rect(0.61 + k * 0.87, 2.02, 0.79, 0.064, k < i ? mint : k === i ? gold : panel);
    rect(0.6, 2.42, 7.99, 3.47, panel);
    text(name + '   /   ' + speaker, 0.9, 2.64, 7.26, 0.46, 21, { bold: true, color: gold });
    text(prompt, 0.9, 3.14, 7.29, 1.02, 21);
    text('A    ' + choice, 0.9, 4.42, 7.18, 0.45, 19, { color: mint, bold: true });
    text('B    ' + other, 0.9, 4.96, 7.18, 0.45, 19, { color: sky, bold: true });
    const qr = QR(0, 'M');
    qr.addData(link('voyage=story'));
    qr.make();
    // PptxGenJS 4.0.1 writes picture relationships verbatim. The QR payload itself uses the raw URL.
    slide.addImage({
      data: qr.createDataURL(10, 40),
      x: 9.47,
      y: 2.42,
      w: 2.75,
      h: 2.75,
      altText: 'Scan to open Week ' + w + ' on Code Rover',
      hyperlink: { url: link('voyage=story').replaceAll('&', '&amp;') },
    });
    text('engg1001.sciget.org', 8.88, 5.36, 3.92, 0.38, 17, { align: 'center', color: sky, bold: true });
    const lab = labWeeks.indexOf(w);
    btn('Open Live', 'live=1', 0.6, 2.28, mint);
    btn(
      w === 14 ? 'Return to Earth' : lab >= 0 ? 'Engineering lab' : 'Radio story',
      w === 14 ? 'voyage=return' : lab >= 0 ? 'voyage=lab&lab=' + lab : 'voyage=story',
      3.06,
      2.43,
      sky,
    );
    btn('Worked example', 'learn=guide', 5.67, 2.24, sky);
    btn('Paper practice', 'voyage=paper', 8.09, 2.19, sky);
    btn('15-min catch-up', 'voyage=catchup', 10.46, 2.26, gold);
    slide.addNotes(
      'Show this slide in presentation mode. Select Open Live, create a room and open the separate classroom display. Show its QR for joining. The slide QR opens solo practice. From Voyage activities choose Crew decision. Then try Concept check. ' +
        q.idea +
        '. ' +
        q.activity +
        ' Pause for a discussion before Follow-up check. Revisit Week ' +
        w +
        ' in a later lecture with Delayed check. Use Switch to paper if needed. Close the room and export the semester backup.',
    );
  }
  await deck.writeFile({ fileName: filename, compression: true });
}
