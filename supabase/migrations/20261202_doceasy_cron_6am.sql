-- Sincronizzazione DocEasy ogni mattina alle 6:00 (ora italiana).
-- Da eseguire UNA VOLTA nell'SQL Editor di Supabase, dopo il deploy della funzione "doceasy".
-- Sostituisci <CRON_SECRET> con lo STESSO valore impostato con `supabase secrets set CRON_SECRET=...`
-- (non committare mai il file con il valore reale).
--
-- pg_cron lavora in UTC: si programmano le 04:00 e le 05:00 UTC e la funzione parte davvero solo
-- quando in Italia sono le 6 (05:00 UTC con l'ora solare, 04:00 UTC con l'ora legale).

create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('doceasy-sync-6am-a') where exists (select 1 from cron.job where jobname = 'doceasy-sync-6am-a');
select cron.unschedule('doceasy-sync-6am-b') where exists (select 1 from cron.job where jobname = 'doceasy-sync-6am-b');

select cron.schedule('doceasy-sync-6am-a', '0 4 * * *', $$
  select net.http_post(
    url := 'https://uagjyykdrwvzhcemlcwk.supabase.co/functions/v1/doceasy',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', '<CRON_SECRET>'),
    body := '{"action":"sync","scheduled":true}'::jsonb,
    timeout_milliseconds := 150000);
$$);
select cron.schedule('doceasy-sync-6am-b', '0 5 * * *', $$
  select net.http_post(
    url := 'https://uagjyykdrwvzhcemlcwk.supabase.co/functions/v1/doceasy',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', '<CRON_SECRET>'),
    body := '{"action":"sync","scheduled":true}'::jsonb,
    timeout_milliseconds := 150000);
$$);
