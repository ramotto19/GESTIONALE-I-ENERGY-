# Gestionale I-Energy

App web (PWA) per commesse, planning, personale, azienda, documentale, scadenzario e ore.

- **Accesso:** Google, tramite Supabase.
- **Dati:** Supabase (tabella `docs`), aggiornamenti in tempo reale.
- **File:** Google Drive, tramite il backend Apps Script (`apps-script/Code.gs`), che riconosce l'accesso Supabase.
- `privacy.html`: informativa privacy richiesta da Google.

## Sincronizzazione fatture con DocEasy

Le fatture passive e attive vengono importate da DocEasy (dal 01/10/2026) con il pulsante **Sincronizza da DocEasy**
nella pagina Fatture; la sincronizzazione parte anche da sola quando un amministratore apre la pagina (al massimo ogni 6 ore).
Le fatture già presenti (importate a mano o da una sincronizzazione precedente) non vengono duplicate: l'id è calcolato da
tipo, P.IVA, numero e data, e ogni fattura sincronizzata conserva anche l'id DocEasy (`deId`).

Le chiavi DocEasy restano nella funzione Supabase `supabase/functions/doceasy`, mai nella pagina web.

Configurazione (una sola volta, con la [Supabase CLI](https://supabase.com/docs/guides/cli)):

```
supabase secrets set DOCEASY_API_KEY=... DOCEASY_API_SECRET=... DOCEASY_PIVA=IT01234567891 --project-ref uagjyykdrwvzhcemlcwk
supabase functions deploy doceasy --project-ref uagjyykdrwvzhcemlcwk
```

Le chiavi si generano in DocEasy: Area Clienti → Gestione Account → Gestisci API Key. Se non c'è la P.IVA usare `DOCEASY_CF`.
Facoltativi: `DOCEASY_BASE_URL` (default `https://webapide.aliasgrouplab.it`) e `ADMIN_EMAILS`.
