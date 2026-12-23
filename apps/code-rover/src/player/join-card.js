// The class code with its QR code and join link, for the desk and the projector.
import qrcode from 'qrcode-generator';
import { el } from './dom.js';

export function joinCard(code, { compact = false } = {}) {
  const link = new URL('?join=' + code, location.href).href;
  const qr = qrcode(0, 'M');
  qr.addData(link);
  qr.make();
  const label = el('strong', { class: compact ? '' : 'nd-qr-code', 'data-code-text': '' }, code);
  const card = el('div', { class: compact ? 'nd-report-stack nd-qr-compact' : 'nd-report-stack', 'data-join': '' },
    !compact && label,
    el('div', { class: 'nd-qr-panel' }, el('img', { src: qr.createDataURL(6, 12), alt: 'QR code to join the class' })),
    el('a', { href: link, target: '_blank', rel: 'noopener', 'data-join-link': '' }, link.replace(/^https?:\/\//, '')));
  return compact ? el('details', {}, el('summary', {}, 'Invite students · ', label), card) : card;
}

// The desk mirrors its editor and output to a projector window of the same browser.
export const mirror = code => new BroadcastChannel('engg1001.screen.' + code);
