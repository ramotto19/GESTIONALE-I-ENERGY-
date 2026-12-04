// Supabase Edge Function "doceasy": sincronizza le fatture passive e attive da DocEasy nel gestionale.
//  - ogni mattina alle 6:00 (ora italiana) da pg_cron (vedi migrations/), senza nessuno connesso
//  - a richiesta, dal pulsante «Sincronizza da DocEasy» (solo amministratori)
// Le chiavi DocEasy restano qui (secret di Supabase) e non arrivano mai nella pagina web.
// Salva i dati contabili (fornitore/cliente, numero, data, scadenza, modalità di pagamento, imponibile, IVA, totale);
// non salva l'XML. I doppioni sono esclusi dallo stesso id usato dall'importazione manuale degli XML.
//
// Secret: DOCEASY_API_KEY, DOCEASY_API_SECRET, DOCEASY_PIVA (es. IT01234567891) oppure DOCEASY_CF, CRON_SECRET
//         facoltativi: DOCEASY_BASE_URL, DOCEASY_DAL (default 2026-10-01), ADMIN_EMAILS
import { createClient } from 'npm:@supabase/supabase-js@2';
import { commessaDaTesto, fattId, parseFatture, xmlDaBytes } from './fatture.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const ADMINS = (Deno.env.get('ADMIN_EMAILS') ?? 'srlienergy@gmail.com,mr.rachel19@gmail.com')
  .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
const BUDGET_MS = 100_000; // oltre questo tempo si ferma e riprende alla sincronizzazione successiva

const romeHour = () => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Rome', hour: 'numeric', hourCycle: 'h23' }).format(new Date()));
const romeDay = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());

function b64ToBytes(s: string): Uint8Array {
  const bin = atob(s.replace(/\s+/g, '')), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

// DocEasy risponde con "ID", "TipoDocumento", "StatoDocumento"... (produzione) oppure "id", "tipoDocumento"... (test):
// i nomi dei campi si portano tutti in minuscolo (id, tipodocumento, statodocumento, data, nomefile...).
const lowerKeys = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
const asArray = (j: unknown): Record<string, unknown>[] =>
  (Array.isArray(j) ? j : (j && typeof j === 'object' ? ((Object.values(j as object).find(Array.isArray) as Record<string, unknown>[]) ?? []) : []))
    .filter((x) => x && typeof x === 'object').map(lowerKeys);

/** Elenca i documenti dal giorno `dal`: prima con il filtro di DocEasy, e se non torna nulla con l'elenco completo (filtrato qui). */
async function elenca(base: string, seg: string, H: Record<string, string>, dal: string, diag: string[]) {
  const out: Record<string, unknown>[] = [];
  let skip = 0;
  for (let pag = 0; pag < 50; pag++) {
    const r = await fetch(`${base}/api/${seg}/elenco-filtro/${skip}`, {
      method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify({ dataDocumentoDa: `${dal}T00:00:00` }),
    });
    const txt = await r.text();
    if (!r.ok) throw new Error(`DocEasy (${seg}, filtro) ha risposto ${r.status}: ${txt.slice(0, 200)}`);
    let arr: Record<string, unknown>[] = []; try { arr = asArray(JSON.parse(txt)); } catch { /* risposta non JSON */ }
    if (pag === 0) diag.push(`${seg} filtro: HTTP ${r.status}, ${arr.length} doc, risposta="${txt.slice(0, 100)}"`);
    out.push(...arr);
    if (arr.length < 2000) break;
    skip += arr.length;
  }
  if (out.length) return out;

  let ultimo = 0, totale = 0, recente = '';
  for (let pag = 0; pag < 100; pag++) {
    const r = await fetch(`${base}/api/${seg}/elenco/${ultimo}`, { headers: H });
    const txt = await r.text();
    if (!r.ok) throw new Error(`DocEasy (${seg}, elenco) ha risposto ${r.status}: ${txt.slice(0, 200)}`);
    let arr: Record<string, unknown>[] = []; try { arr = asArray(JSON.parse(txt)); } catch { /* risposta non JSON */ }
    if (pag === 0) diag.push(`${seg} elenco completo: HTTP ${r.status}, ${arr.length} doc, risposta="${txt.slice(0, 100)}"`);
    totale += arr.length;
    for (const d of arr) {
      const dt = String(d.data ?? '').slice(0, 10);
      if (dt > recente) recente = dt;
      if (!dt || dt >= dal) out.push(d);
      if (Number.isInteger(Number(d.id)) && Number(d.id) > ultimo) ultimo = Number(d.id);
    }
    if (arr.length < 2000) break;
  }
  diag.push(`${seg} elenco completo: ${totale} doc in totale, data più recente ${recente || 'n/d'}, dal ${dal}: ${out.length}`);
  return out;
}

// deno-lint-ignore no-explicit-any
async function readAll(sb: any, col: string) {
  const rows: { path: string; data: Record<string, unknown> }[] = [];
  for (let from = 0; ; from += 1000) {
    const r = await sb.from('docs').select('path,data').eq('col', col).order('path').range(from, from + 999);
    if (r.error) throw new Error(r.error.message);
    rows.push(...(r.data ?? []));
    if (!r.data || r.data.length < 1000) break;
  }
  return rows;
}

async function sync() {
  const key = Deno.env.get('DOCEASY_API_KEY'), secret = Deno.env.get('DOCEASY_API_SECRET');
  const piva = Deno.env.get('DOCEASY_PIVA'), cf = Deno.env.get('DOCEASY_CF');
  if (!key || !secret || (!piva && !cf)) throw new Error('Credenziali DocEasy non configurate su Supabase.');
  const base = (Deno.env.get('DOCEASY_BASE_URL') ?? 'https://webapide.aliasgrouplab.it').replace(/\/+$/, '');
  const dal = Deno.env.get('DOCEASY_DAL') ?? '2026-10-01';
  const H: Record<string, string> = { APIKey: key, APISecret: secret, Accept: 'application/json' };
  if (piva) H.PartitaIva = piva; else H.CodiceFiscale = cf!;

  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  const t0 = Date.now(), oggi = romeDay();
  const fatt = await readAll(sb, 'fatture');
  const idEsistenti = new Set(fatt.map((r) => r.path.slice('fatture/'.length)));
  // fatture già importate e complete (rateOk): non servono come «nuove», ma a ogni sincronizzazione si rileggono comunque per aggiornare la descrizione
  const deNoti = new Set(fatt.filter((r) => r.data?.rateOk === true).map((r) => r.data?.deId).filter(Boolean) as string[]);
  const pathDaId = new Map(fatt.map((r) => [r.path.slice('fatture/'.length), r.path]));
  // Fatture inserite a mano o con altre procedure hanno un id diverso da quello calcolato dall'XML: si riconoscono anche
  // per tipo + data + totale + numero (confronto elastico: "FV/2026/12" e "12" sono la stessa fattura).
  const norm = (x: unknown) => String(x ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const chiave = (dir: unknown, data: unknown, tot: unknown) => `${dir}|${String(data ?? '').slice(0, 10)}|${(Math.round(Number(tot) * 100) / 100).toFixed(2)}`;
  const perChiave = new Map<string, { path: string; num: string; data: Record<string, unknown> }[]>();
  const indicizza = (path: string, data: Record<string, unknown>) => {
    const k = chiave(data.dir, data.data, data.tot);
    perChiave.set(k, [...(perChiave.get(k) ?? []), { path, num: norm(data.numero), data }]);
  };
  fatt.forEach((r) => indicizza(r.path, r.data));
  const commesse = (await readAll(sb, 'commesse')).map((r) => ({ id: r.path.slice('commesse/'.length), codice: r.data?.codice as string | undefined }));

  const st = { nuove: 0, doppioni: 0, errori: 0, restanti: 0, collegate: 0, viste: 0, rate: 0, rilette: 0, descrizioni: 0 };
  const errDettagli: string[] = [], diag: string[] = [];

  /** Completa una fattura già presente SENZA toccare i dati scritti a mano: rilegge la riga al momento, aggiunge solo
   *  ciò che manca (id DocEasy, modalità) e le rate solo se non ci sono già acconti o rate registrati. */
  const completa = async (path: string, r: { modalita: string; modalitaCodice: string; acconti: unknown[]; descrizione: string }, deId: string) => {
    const cur = await sb.from('docs').select('data').eq('path', path).maybeSingle();
    if (cur.error) throw new Error(cur.error.message);
    if (!cur.data) return;
    const d = cur.data.data as Record<string, unknown>, nd: Record<string, unknown> = {};
    if (!d.deId) nd.deId = deId;
    if (!d.modalita && r.modalita) { nd.modalita = r.modalita; nd.modalitaCodice = r.modalitaCodice; }
    if (!d.rateOk) {
      nd.rateOk = true;
      if (r.acconti.length && !((d.acconti as unknown[] | undefined) ?? []).length) { nd.acconti = r.acconti; st.rate++; }
    }
    // Descrizione: si aggiorna solo se è cambiata in DocEasy e se non è stata modificata a mano (cioè se è ancora uguale
    // all'ultima descrizione importata, salvata in descrizioneDE). Le descrizioni scritte da te non si toccano mai.
    const nuovaD = r.descrizione ?? '', corr = String(d.descrizione ?? ''), ultima = d.descrizioneDE as string | undefined;
    if (ultima === undefined) {
      if (!corr && nuovaD) { nd.descrizione = nuovaD; nd.descrizioneDE = nuovaD; st.descrizioni++; }
      else if (corr && corr === nuovaD) nd.descrizioneDE = nuovaD;
    } else if (nuovaD !== ultima) {
      if (corr === ultima || !corr) { nd.descrizione = nuovaD; st.descrizioni++; }
      nd.descrizioneDE = nuovaD;
    }
    if (!Object.keys(nd).length) return;
    const u = await sb.from('docs').update({ data: { ...d, ...nd } }).eq('path', path);
    if (u.error) throw new Error(u.error.message);
    const k = perChiave.get(chiave(d.dir, d.data, d.tot))?.find((c) => c.path === path);
    if (k) Object.assign(k.data, nd);
  };

  for (const dir of ['P', 'A'] as const) {
    const seg = dir === 'A' ? 'documentoattivo' : 'documentopassivo';
    const nuovi: Record<string, unknown>[] = [], noti: Record<string, unknown>[] = [];
    const arr = await elenca(base, seg, H, dal, diag);
    st.viste += arr.length;
    for (const d of arr) {
      if (!Number.isInteger(Number(d.id))) { st.errori++; if (errDettagli.length < 10) errDettagli.push(`documento senza id: ${JSON.stringify(Object.keys(d)).slice(0, 120)}`); continue; }
      if (dir === 'P' && (Number(d.statodocumento) === 32 || /rifiutat/i.test(String(d.statodocumento ?? '')))) continue; // fatture rifiutate
      if (!deNoti.has(`${dir}:${d.id}`)) nuovi.push(d); else noti.push(d);
    }
    noti.sort((x, y) => String(y.data ?? '').localeCompare(String(x.data ?? ''))); // prima le più recenti
    const nNuovi = nuovi.length, coda = [...nuovi, ...noti];

    let i = 0;
    await Promise.all([0, 1, 2, 3].map(async () => {
      while (i < coda.length) {
        if (Date.now() - t0 > BUDGET_MS) { st.restanti += Math.max(0, nNuovi - i); return; }
        const noto = i >= nNuovi, d = coda[i++], deId = `${dir}:${d.id}`;
        let raw = new Uint8Array(0);
        try {
          const f = await fetch(`${base}/api/${seg}/${d.id}/file`, { headers: H });
          if (!f.ok) throw new Error(`file ${f.status}`);
          // lo Swagger dichiara un JSON base64, ma può arrivare anche il file grezzo: gestiamo entrambi
          raw = new Uint8Array(await f.arrayBuffer());
          if (raw[0] === 0x22) raw = b64ToBytes(JSON.parse(new TextDecoder().decode(raw)));
          else if (raw[0] !== 0x3c && raw[0] !== 0x30) { try { raw = b64ToBytes(new TextDecoder().decode(raw)); } catch { /* resta com'è */ } }
          for (const r of parseFatture(xmlDaBytes(raw), dir, oggi)) {
            const id = fattId(r);
            if (idEsistenti.has(id)) { if (!noto) st.doppioni++; const pth = pathDaId.get(id); if (pth) await completa(pth, r, deId); continue; } // già presente (stesso id)
            const a = norm(r.numero);
            const gia = (perChiave.get(chiave(r.dir, r.data, r.tot)) ?? []).find((c) => c.num === a || (a.length >= 2 && c.num.length >= 2 && (a.endsWith(c.num) || c.num.endsWith(a))));
            if (gia) { // già presente con un altro id (inserita a mano o in altro modo): non si duplica, si completano solo i dati mancanti
              if (!noto) st.doppioni++;
              await completa(gia.path, r, deId);
              continue;
            }
            idEsistenti.add(id); pathDaId.set(id, `fatture/${id}`);
            const cid = commessaDaTesto(r._testo, commesse);
            // deno-lint-ignore no-explicit-any
            const doc: any = { ...r, file: null, deId, rateOk: true, descrizioneDE: r.descrizione, sincronizzataIl: new Date().toISOString() };
            delete doc._testo;
            if (!doc.acconti.length) delete doc.acconti; else st.rate++;
            if (cid) { doc.commessaId = cid; st.collegate++; }
            const w = await sb.from('docs').upsert({ path: `fatture/${id}`, data: doc }, { onConflict: 'path', ignoreDuplicates: true });
            if (w.error) throw new Error(w.error.message);
            indicizza(`fatture/${id}`, doc);
            st.nuove++;
          }
          if (noto) st.rilette++;
        } catch (e) {
          st.errori++;
          if (errDettagli.length < 10) {
            const ini = Array.from(raw.slice(0, 24)).map((x) => (x >= 32 && x < 127 ? String.fromCharCode(x) : '.')).join('');
            errDettagli.push(`${deId}: ${(e as Error).message} [${raw.length} byte, inizia con "${ini}", file ${d.nomefile ?? '?'}]`);
          }
        }
      }
    }));
  }

  await sb.from('docs').upsert({ path: 'sistema/doceasySync', data: { ultimaEsecuzione: new Date().toISOString(), ...st, errDettagli, diag } });
  if (!st.viste) throw new Error(`DocEasy non ha restituito fatture dal ${dal} (host ${new URL(base).host}). ${diag.join(' | ')}`);
  return { ...st, errDettagli };
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const b = await req.json().catch(() => ({}));
    const cs = Deno.env.get('CRON_SECRET'), isCron = !!cs && req.headers.get('x-cron-secret') === cs;
    if (!isCron) { // chiamata dalla pagina: solo amministratori del gestionale
      const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
        global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
      });
      const { data, error } = await sb.auth.getUser();
      const email = data?.user?.email?.toLowerCase();
      if (error || !email || !ADMINS.includes(email)) return json({ error: 'Non autorizzato.' }, 403);
    } else if (b.scheduled && romeHour() !== 6) {
      return json({ saltata: true, motivo: 'Non sono le 6 in Italia (ora legale/solare).' });
    }
    if (b.action !== 'sync') return json({ error: 'Azione non valida.' }, 400);
    return json(await sync());
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
