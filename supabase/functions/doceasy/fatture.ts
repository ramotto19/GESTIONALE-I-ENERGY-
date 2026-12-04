// Lettura delle fatture elettroniche (FatturaPA) per la sincronizzazione notturna con DocEasy.
// Replica la logica di parseFatture() / fattId() della pagina (index.html): stessi campi e stesso id,
// così una fattura già importata a mano non viene mai duplicata. Nessuna dipendenza esterna.

type N = { name: string; text: string; kids: N[] };

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const dec = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') { const c = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : m; }
    return ENT[e.toLowerCase()] ?? m;
  });

/** Albero XML minimale: i prefissi dei namespace vengono tolti (ds:Signature -> Signature). */
export function parseXml(xml: string): N {
  const root: N = { name: '#root', text: '', kids: [] }, stack: N[] = [root];
  const re = /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([A-Za-z_][\w.\-]*:)?([A-Za-z_][\w.\-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[4] !== undefined) {
      if (m[2]) { if (stack.length > 1) stack.pop(); }
      else { const n: N = { name: m[4], text: '', kids: [] }; top.kids.push(n); if (!m[6]) stack.push(n); }
    } else if (m[7] !== undefined) top.text += dec(m[7]);
  }
  if (stack.length !== 1 || !root.kids.length) throw new Error('XML non valido');
  return root.kids[0];
}

const kids = (n: N, name: string) => n.kids.filter((c) => c.name === name);
const dig = (n: N, path: string): N[] => path.split('/').reduce((cur: N[], p) => cur.flatMap((x) => kids(x, p)), [n]);
const tx = (n: N | undefined, path: string) => { const r = n ? dig(n, path)[0] : undefined; return r ? r.text.trim() : ''; };
const num = (v: unknown) => { const x = parseFloat(String(v ?? '').replace(',', '.')); return Number.isFinite(x) ? x : 0; };
const r2 = (x: number) => Math.round(x * 100) / 100;

const anag = (n?: N) => {
  const d = n && dig(n, 'DatiAnagrafici')[0];
  if (!d) return { nome: '', piva: '' };
  const den = tx(d, 'Anagrafica/Denominazione'), pn = (tx(d, 'Anagrafica/Cognome') + ' ' + tx(d, 'Anagrafica/Nome')).trim();
  return { nome: den || pn, piva: tx(d, 'IdFiscaleIVA/IdCodice') || tx(d, 'CodiceFiscale') };
};

/** Modalità di pagamento FatturaPA (codice -> descrizione) */
export const MOD_PAG: Record<string, string> = {
  MP01: 'Contanti', MP02: 'Assegno', MP03: 'Assegno circolare', MP04: 'Contanti presso Tesoreria', MP05: 'Bonifico',
  MP06: 'Vaglia cambiario', MP07: 'Bollettino bancario', MP08: 'Carta di pagamento', MP09: 'RID', MP10: 'RID utenze',
  MP11: 'RID veloce', MP12: 'RIBA', MP13: 'MAV', MP14: 'Quietanza erario', MP15: 'Giroconto', MP16: 'Domiciliazione bancaria',
  MP17: 'Domiciliazione postale', MP18: 'Bollettino postale', MP19: 'SEPA Direct Debit', MP20: 'SEPA DD CORE',
  MP21: 'SEPA DD B2B', MP22: 'Trattenuta su somme già riscosse', MP23: 'PagoPA',
};

/** Estrae l'XML anche da un .p7m (firma CAdES con l'XML in chiaro dentro).
 *  Nei .p7m grandi l'XML è spezzato in blocchi da ~1000 byte, ognuno preceduto da una piccola intestazione binaria
 *  (04 82 xx xx, 04 81 xx oppure 04 xx): il byte 0x04 non può comparire in un XML valido, quindi si tolgono
 *  queste intestazioni prima di leggere il testo. */
export function xmlDaBytes(bytes: Uint8Array): string {
  const txt0 = new TextDecoder('latin1').decode(bytes);
  let s0 = txt0.indexOf('<?xml'); const s1 = txt0.search(/<(?:[A-Za-z0-9_]+:)?FatturaElettronica[\s>]/);
  if (s0 < 0 || (s1 >= 0 && s0 > s1)) s0 = s1;
  const grezzo = bytes.subarray(Math.max(s0, 0));
  const pulito: number[] = [];
  for (let i = 0; i < grezzo.length; i++) {
    const b = grezzo[i];
    if (b === 0x04 && i + 1 < grezzo.length) {
      const l = grezzo[i + 1];
      if (l === 0x82) { i += 3; continue; }
      if (l === 0x81) { i += 2; continue; }
      if (l < 0x80) { i += 1; continue; }
    }
    pulito.push(b);
  }
  const txt = new TextDecoder('utf-8').decode(Uint8Array.from(pulito)), re = /<\/(?:[A-Za-z0-9_]+:)?FatturaElettronica>/g;
  let end = -1, m: RegExpExecArray | null;
  while ((m = re.exec(txt))) end = m.index + m[0].length;
  if (end < 0 || s0 < 0) throw new Error('Non è una fattura elettronica');
  return txt.slice(0, end);
}

/** Modalità FatturaPA -> valori del menu «Modalità» del gestionale */
const MOD_APP: Record<string, string> = { MP01: 'CONTANTI', MP02: 'ASSEGNO', MP03: 'ASSEGNO', MP05: 'BONIFICO', MP08: 'CARTA', MP12: 'RIBA', MP15: 'BONIFICO' };

export type Rata = { data: string; importo: number; pagato: boolean; modalita: string; note: string; rata: true };

export type Fattura = {
  dir: 'P' | 'A'; numero: string; data: string; tipoDoc: string; controparte: string; piva: string;
  imponibile: number; iva: number; tot: number; scadenza: string; modalita: string; modalitaCodice: string;
  descrizione: string; pagata: boolean; importatoIl: string; acconti: Rata[]; _testo: string;
};

export function parseFatture(xml: string, dir: 'P' | 'A', oggi: string): Fattura[] {
  const root = parseXml(xml);
  if (!/FatturaElettronica$/.test(root.name)) throw new Error('Non è una fattura elettronica');
  const head = kids(root, 'FatturaElettronicaHeader')[0];
  const ced = anag(head && dig(head, 'CedentePrestatore')[0]), ces = anag(head && dig(head, 'CessionarioCommittente')[0]);
  const out = kids(root, 'FatturaElettronicaBody').map((b) => {
    const dg = 'DatiGenerali/DatiGeneraliDocumento/', td = tx(b, dg + 'TipoDocumento'), sg = (td === 'TD04' || td === 'TD08') ? -1 : 1;
    const riep = dig(b, 'DatiBeniServizi/DatiRiepilogo');
    const imp = riep.reduce((t, r) => t + num(tx(r, 'ImponibileImporto')), 0), iva = riep.reduce((t, r) => t + num(tx(r, 'Imposta')), 0);
    const tot = num(tx(b, dg + 'ImportoTotaleDocumento')) || (imp + iva);
    const pag = dig(b, 'DatiPagamento/DettaglioPagamento');
    const sc = pag.map((r) => tx(r, 'DataScadenzaPagamento')).filter(Boolean).sort()[0] || '';
    const codici = [...new Set(pag.map((r) => tx(r, 'ModalitaPagamento')).filter(Boolean))];
    const causale = dig(b, dg + 'Causale').map((x) => x.text.trim()).join(' ');
    const linee = dig(b, 'DatiBeniServizi/DettaglioLinee').slice(0, 3).map((l) => tx(l, 'Descrizione')).join(' · ');
    const ordine = dig(b, 'DatiGenerali/DatiOrdineAcquisto/IdDocumento').map((x) => x.text.trim()).join(' ');
    const cp = dir === 'P' ? ced : ces;
    // pagamento a rate: più «DettaglioPagamento», ognuno con scadenza e importo -> una voce non ancora pagata per rata
    const rateOk = sg === 1 && pag.length > 1 && pag.every((r) => tx(r, 'DataScadenzaPagamento') && num(tx(r, 'ImportoPagamento')) > 0);
    const acconti: Rata[] = rateOk
      ? pag.map((r) => ({ data: tx(r, 'DataScadenzaPagamento'), importo: r2(num(tx(r, 'ImportoPagamento'))), modalita: MOD_APP[tx(r, 'ModalitaPagamento')] || 'ALTRO' }))
          .sort((a, c) => a.data.localeCompare(c.data))
          .map((r, i, a) => ({ ...r, pagato: false, note: `Rata ${i + 1}/${a.length}`, rata: true as const }))
      : [];
    return {
      dir, numero: tx(b, dg + 'Numero'), data: tx(b, dg + 'Data'), tipoDoc: td, controparte: cp.nome, piva: cp.piva,
      imponibile: r2(sg * imp), iva: r2(sg * iva), tot: r2(sg * tot), scadenza: sc,
      modalita: codici.map((c) => MOD_PAG[c] || c).join(', '), modalitaCodice: codici.join(','),
      descrizione: [causale, linee].filter(Boolean).join(' — ').slice(0, 400), pagata: false, importatoIl: oggi, acconti,
      _testo: [causale, linee, ordine].join(' '),
    } as Fattura;
  });
  if (!out.length) throw new Error('Fattura senza corpo');
  return out;
}

/* identici a hashC / fattId della pagina: lo stesso id vuol dire "stessa fattura" */
const hashC = (t: string) => { let h = 5381; String(t).split('').forEach((ch) => { h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0; }); return h.toString(36); };
export const fattId = (r: { dir: string; piva: string; numero: string; data: string }) => {
  const k = [r.dir, r.piva, r.numero, r.data].join('|');
  return 'f' + hashC(k) + hashC(k.split('').reverse().join(''));
};

/** Commessa citata nel testo (causale/righe/ordine) tramite il suo codice, come commessaDaTesto() della pagina. */
export const commessaDaTesto = (t: string, commesse: { id: string; codice?: string }[]) => {
  const c = commesse.find((x) => x.codice && new RegExp('(^|[^0-9A-Za-z])' + String(x.codice).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^0-9A-Za-z])', 'i').test(t));
  return c ? c.id : '';
};
