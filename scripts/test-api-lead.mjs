#!/usr/bin/env node
// Tests de functions/api/lead.js SANS aucun envoi réel : fetch est remplacé par
// un faux Brevo (tout autre appel réseau fait échouer le test).
// Usage : node scripts/test-api-lead.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const lead = await import(pathToFileURL(path.join(root, 'functions/api/lead.js')).href);

let calls = [];
let brevoStatus = 201;
let brevoThrows = false;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (!u.startsWith('https://api.brevo.com/')) throw new Error('Appel réseau interdit : ' + u);
  calls.push({ url: u, body: JSON.parse(init.body) });
  if (brevoThrows) throw new TypeError('fetch failed');
  return new Response('{}', { status: brevoStatus });
};
const logs = [];
console.error = (...a) => logs.push(a.join(' '));

let ip = 0;
function req(body, { form = false } = {}) {
  ip++;
  const headers = { 'cf-connecting-ip': `10.1.0.${ip}`, origin: 'https://maprimeadapt-idf.fr' };
  if (form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    return new Request('https://maprimeadapt-idf.fr/api/lead', { method: 'POST', headers, body: new URLSearchParams(body).toString() });
  }
  headers['content-type'] = 'application/json';
  return new Request('https://maprimeadapt-idf.fr/api/lead', { method: 'POST', headers, body: JSON.stringify(body) });
}
const KEY = { BREVO_API_KEY: 'cle-factice' };
const LEAD = { prenom: 'Marie', nom: 'Dupont', telephone: '06 12 34 56 78', cp: '94000', situation: 'Test', source: 'test', page: '/departements/94-val-de-marne.html', message: 'Bonjour' };
const results = [];
async function t(name, fn) {
  calls = []; logs.length = 0; brevoStatus = 201; brevoThrows = false;
  try { await fn(); results.push(['OK  ', name]); }
  catch (e) { results.push(['ÉCHEC', name + ' : ' + e.message]); process.exitCode = 1; }
}

await t('sans BREVO_API_KEY : 503 explicite, aucun appel Brevo, journal sans donnée personnelle', async () => {
  const r = await lead.onRequestPost({ request: req(LEAD), env: {} });
  assert.equal(r.status, 503);
  const j = await r.json();
  assert.equal(j.ok, undefined);
  assert.equal(j.code, 'not_configured');
  assert.match(j.error, /n'a pas pu être envoyée/);
  assert.equal(calls.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /BREVO_API_KEY absente/);
  for (const pii of ['Marie', 'Dupont', '06 12', '0612', '94000', 'Bonjour']) assert.ok(!logs[0].includes(pii), 'donnée personnelle dans le journal : ' + pii);
});

await t('Brevo simulé OK : 200 { ok:true }, contact + e-mail, page d\'origine dans la notification', async () => {
  const r = await lead.onRequestPost({ request: req(LEAD), env: KEY });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.endsWith('/v3/contacts'));
  assert.ok(calls[1].url.endsWith('/v3/smtp/email'));
  assert.match(calls[1].body.htmlContent, /Page d'origine : \/departements\/94-val-de-marne\.html/);
  assert.match(calls[1].body.htmlContent, /source : test/);
  assert.match(calls[1].body.htmlContent, /message : Bonjour/);
});

await t('Brevo simulé en erreur 500 : 502, jamais de faux ok', async () => {
  brevoStatus = 500;
  const r = await lead.onRequestPost({ request: req(LEAD), env: KEY });
  assert.equal(r.status, 502);
  assert.equal((await r.json()).code, 'brevo_error');
  assert.ok(logs.some((l) => /smtp\/email a répondu 500/.test(l)));
  for (const l of logs) assert.ok(!l.includes('Marie') && !l.includes('0612') && !l.includes('06 12'));
});

await t('Brevo injoignable (erreur réseau) : 502', async () => {
  brevoThrows = true;
  const r = await lead.onRequestPost({ request: req(LEAD), env: KEY });
  assert.equal(r.status, 502);
});

await t('Champs historiques acceptés (tel, nom « Prénom Nom »)', async () => {
  const r = await lead.onRequestPost({ request: req({ nom: 'Jean Martin', tel: '0612345678', source: 'remplacer-fioul-pac-creteil-94' }), env: KEY });
  assert.equal(r.status, 200);
  assert.equal(calls[0].body.firstName, 'Jean');
  assert.equal(calls[0].body.lastName, 'Martin');
});

await t('Newsletter / guide : e-mail sans téléphone accepté', async () => {
  const r = await lead.onRequestPost({ request: req({ prenom: 'Ana', email: 'ana@example.org', newsletter: true, source: 'newsletter' }), env: KEY });
  assert.equal(r.status, 200);
  assert.equal(calls[0].body.email, 'ana@example.org');
});

await t('Ni téléphone ni e-mail : 400', async () => {
  const r = await lead.onRequestPost({ request: req({ prenom: 'X' }), env: KEY });
  assert.equal(r.status, 400);
  assert.equal(calls.length, 0);
});

await t('Formulaire HTML sans JavaScript : 303 vers /merci.html si succès', async () => {
  const r = await lead.onRequestPost({ request: req({ prenom: 'Paul', tel: '0612345678', source: 'pac-melun-77' }, { form: true }), env: KEY });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/merci.html');
});

await t('Formulaire HTML sans JavaScript et sans clé : page d\'erreur 503, pas de /merci', async () => {
  const r = await lead.onRequestPost({ request: req({ prenom: 'Paul', tel: '0612345678' }, { form: true }), env: {} });
  assert.equal(r.status, 503);
  assert.equal(r.headers.get('location'), null);
  assert.match(await r.text(), /n&#39;a pas pu|n'a pas pu/);
});

await t('OPTIONS : 204', async () => {
  const r = await lead.onRequestOptions({ request: new Request('https://maprimeadapt-idf.fr/api/lead', { method: 'OPTIONS' }) });
  assert.equal(r.status, 204);
});

for (const [s, n] of results) process.stdout.write(`${s} ${n}\n`);
