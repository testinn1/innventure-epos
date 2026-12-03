import { vatSummary, type ReceiptData } from './tickets.js';
import { tenderName } from './tickets.js';

const gbp = (p: number) => `${p < 0 ? '-' : ''}£${(Math.abs(p) / 100).toFixed(2)}`;
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
const when = (d: Date) => d.toLocaleString('en-GB', { timeZone: 'Europe/London', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** The same VAT receipt as the printed one, as an email. */
export function emailReceipt(r: Omit<ReceiptData, 'language' | 'columns'>) {
  const vat = vatSummary(r.lines);
  const rows: [string, string][] = [];
  for (const l of r.lines) rows.push([`${l.qty} × ${l.name}`, gbp(l.total_pence)]);
  const sums: [string, string][] = [['Items', gbp(r.itemsPence)]];
  for (const d of r.discounts ?? []) sums.push([d.name, `-${gbp(d.pence)}`]);
  if (r.servicePence > 0) sums.push([`Service charge ${r.serviceBp / 100}% (optional)`, gbp(r.servicePence)]);
  sums.push(['Total paid', gbp(r.totalPence)]);
  for (const p of r.payments) sums.push([tenderName(p.tender), gbp(p.amount_pence)]);
  const vatRows: [string, string][] = vat.map((v) => [`VAT ${v.code === 'NA' ? 'none' : `${v.rate_bp / 100}%`} on ${gbp(v.gross)}`, gbp(v.vat)]);
  const head = [r.site.legal_name && r.site.legal_name !== r.site.name ? r.site.legal_name : null, r.site.address,
    r.site.vat_number ? `VAT No. ${r.site.vat_number}` : null].filter(Boolean) as string[];

  const subject = `Your receipt from ${r.site.name}`;
  const text = [
    r.site.name, ...head, '',
    `${r.table} · ${r.orderRef} · ${when(r.at)}`, `Served by ${r.server}`, '',
    ...rows.map(([a, b]) => `${a}  ${b}`), '',
    ...sums.map(([a, b]) => `${a}: ${b}`), '',
    ...vatRows.map(([a, b]) => `${a}: ${b}`),
    r.servicePence > 0 ? 'Service charge is optional and has no VAT.' : '',
    r.site.receipt_footer ?? '',
  ].join('\n');

  const tr = (cells: [string, string], bold = false) =>
    `<tr><td style="padding:2px 0${bold ? ';font-weight:bold' : ''}">${esc(cells[0])}</td><td style="padding:2px 0;text-align:right${bold ? ';font-weight:bold' : ''}">${esc(cells[1])}</td></tr>`;
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#222;max-width:480px;margin:0 auto">
<h2 style="margin:16px 0 4px">${esc(r.site.name)}</h2>
${head.map((h) => `<div style="color:#555;font-size:13px">${esc(h)}</div>`).join('')}
<p style="font-size:13px;color:#555">${esc(r.table)} · ${esc(r.orderRef)} · ${esc(when(r.at))}<br>Served by ${esc(r.server)}</p>
<table style="width:100%;border-collapse:collapse;font-size:14px">${rows.map((x) => tr(x)).join('')}</table>
<hr style="border:0;border-top:1px solid #ddd">
<table style="width:100%;border-collapse:collapse;font-size:14px">${sums.map((x) => tr(x, x[0] === 'Total paid')).join('')}</table>
<hr style="border:0;border-top:1px solid #ddd">
<table style="width:100%;border-collapse:collapse;font-size:12px;color:#555">${vatRows.map((x) => tr(x)).join('')}</table>
${r.servicePence > 0 ? '<p style="font-size:12px;color:#555">Service charge is optional and has no VAT.</p>' : ''}
${r.site.receipt_footer ? `<p style="font-size:13px;text-align:center">${esc(r.site.receipt_footer)}</p>` : ''}
</body></html>`;
  return { subject, text, html };
}
