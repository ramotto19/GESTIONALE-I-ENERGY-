// Supabase Edge Function "doceasy": ponte tra il gestionale e le API di DocEasy.
// Le chiavi DocEasy restano QUI (secret di Supabase) e non arrivano mai nella pagina web.
// Può essere chiamata solo da un amministratore del gestionale (token Supabase verificato).
//
// Secret da impostare (vedi README):
//   DOCEASY_API_KEY, DOCEASY_API_SECRET, DOCEASY_PIVA (es. IT01234567891) oppure DOCEASY_CF
//   DOCEASY_BASE_URL (facoltativo, default https://webapide.aliasgrouplab.it)
//   ADMIN_EMAILS (facoltativo, elenco separato da virgole)
import { createClient } from 'npm:@supabase/supabase-js@2';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });

const ADMINS = (Deno.env.get('ADMIN_EMAILS') ?? 'srlienergy@gmail.com,mr.rachel19@gmail.com')
  .split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

function b64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    // 1) solo amministratori del gestionale
    const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
    });
    const { data, error } = await sb.auth.getUser();
    const email = data?.user?.email?.toLowerCase();
    if (error || !email || !ADMINS.includes(email)) return json({ error: 'Non autorizzato.' }, 403);

    // 2) credenziali DocEasy (solo lato server)
    const key = Deno.env.get('DOCEASY_API_KEY'), secret = Deno.env.get('DOCEASY_API_SECRET');
    const piva = Deno.env.get('DOCEASY_PIVA'), cf = Deno.env.get('DOCEASY_CF');
    if (!key || !secret || (!piva && !cf)) return json({ error: 'Credenziali DocEasy non configurate su Supabase.' }, 500);
    const base = (Deno.env.get('DOCEASY_BASE_URL') ?? 'https://webapide.aliasgrouplab.it').replace(/\/+$/, '');
    const headers: Record<string, string> = { APIKey: key, APISecret: secret, Accept: 'application/json' };
    if (piva) headers.PartitaIva = piva; else headers.CodiceFiscale = cf!;

    // 3) richiesta validata
    const b = await req.json().catch(() => ({}));
    const seg = b.dir === 'A' ? 'documentoattivo' : b.dir === 'P' ? 'documentopassivo' : '';
    if (!seg) return json({ error: 'Tipo fattura non valido.' }, 400);

    if (b.action === 'list') {
      const skip = Number.isInteger(b.skip) && b.skip >= 0 ? b.skip : 0;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.dal))) return json({ error: 'Data iniziale non valida.' }, 400);
      const r = await fetch(`${base}/api/${seg}/elenco-filtro/${skip}`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataDocumentoDa: `${b.dal}T00:00:00` }),
      });
      if (!r.ok) return json({ error: `DocEasy ha risposto ${r.status}: ${(await r.text()).slice(0, 200)}` }, 502);
      const arr = await r.json();
      const docs = (Array.isArray(arr) ? arr : []).map((d: Record<string, unknown>) => ({
        id: d.id, numero: d.numero, data: d.data, partitaIva: d.partitaIva, denominazione: d.denominazione,
        importo: d.importo, nomeFile: d.nomeFile, tipoDocumento: d.tipoDocumento, statoDocumento: d.statoDocumento,
      }));
      return json({ docs, fine: docs.length < 2000 });
    }

    if (b.action === 'file') {
      if (!Number.isInteger(b.id) || b.id <= 0) return json({ error: 'Id documento non valido.' }, 400);
      const r = await fetch(`${base}/api/${seg}/${b.id}/file`, { headers });
      if (!r.ok) return json({ error: `DocEasy ha risposto ${r.status} per il documento ${b.id}.` }, 502);
      // Lo Swagger indica "stream binario" ma dichiara un JSON di tipo base64: gestiamo entrambi i casi.
      const raw = new Uint8Array(await r.arrayBuffer());
      const head = new TextDecoder().decode(raw.subarray(0, 1));
      if (head === '"') { // stringa JSON con il base64
        const s = JSON.parse(new TextDecoder().decode(raw));
        return json({ b64: String(s) });
      }
      return json({ b64: b64(raw) });
    }
    return json({ error: 'Azione non valida.' }, 400);
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
