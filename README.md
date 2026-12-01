# Gestionale I-Energy

App web (PWA) per commesse, planning, personale, azienda, documentale, scadenzario e ore.

- **Accesso:** Google, tramite Supabase.
- **Dati:** Supabase (tabella `docs`), aggiornamenti in tempo reale.
- **File:** Google Drive, tramite il backend Apps Script (`apps-script/Code.gs`), che riconosce l'accesso Supabase.
- `privacy.html`: informativa privacy richiesta da Google.

## Sincronizzazione fatture con DocEasy (ogni mattina alle 6:00)

Ogni mattina alle 6:00 (ora italiana) la funzione Supabase `supabase/functions/doceasy` importa da sola le fatture
passive e attive di DocEasy, dal 01/10/2026, anche con nessuno connesso. Il pulsante **Sincronizza da DocEasy**
nella pagina Fatture la lancia subito.

Per ogni fattura salva fornitore/cliente, P.IVA, numero, data, scadenza, **modalità di pagamento**, imponibile, IVA e totale
(non salva l'XML). Se nella causale o nelle righe compare il codice di una commessa, la fattura le viene collegata.
Le fatture già presenti (importate a mano o in una sincronizzazione precedente) non vengono duplicate: l'id è calcolato
da tipo, P.IVA, numero e data, come nell'importazione manuale degli XML. L'esito dell'ultima esecuzione è nel record
`sistema/doceasySync` della tabella `docs`.

Le chiavi DocEasy restano nei secret di Supabase, mai nella pagina web.

Configurazione (una sola volta, con la [Supabase CLI](https://supabase.com/docs/guides/cli)):

```
supabase secrets set DOCEASY_API_KEY=... DOCEASY_API_SECRET=... DOCEASY_PIVA=IT01234567891 CRON_SECRET=<stringa-casuale-lunga> --project-ref uagjyykdrwvzhcemlcwk
supabase functions deploy doceasy --no-verify-jwt --project-ref uagjyykdrwvzhcemlcwk
```

Poi, nell'SQL Editor di Supabase, esegui `supabase/migrations/20261202_doceasy_cron_6am.sql` dopo aver sostituito
`<CRON_SECRET>` con lo stesso valore (due volte nel file; non committarlo con il valore reale).

Le chiavi DocEasy si generano in: Area Clienti → Gestione Account → Gestisci API Key. Se non c'è la P.IVA usa `DOCEASY_CF`.
Facoltativi: `DOCEASY_BASE_URL` (default `https://webapide.aliasgrouplab.it`), `DOCEASY_DAL` (default `2026-10-01`), `ADMIN_EMAILS`.
Ogni esecuzione si ferma dopo circa 100 secondi: se ci sono molte fatture arretrate, le restanti entrano alla sincronizzazione successiva.
