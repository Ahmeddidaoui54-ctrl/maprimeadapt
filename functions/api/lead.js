// Cloudflare Pages Function — POST /api/lead
// Reçoit les leads des formulaires et du chatbot, puis les transmet à Brevo
// (contact ajouté à la liste + e-mail de notification interne).
//
// Variables d'environnement (Cloudflare Pages > Settings > Variables and Secrets),
// lues via context.env (https://developers.cloudflare.com/pages/functions/bindings/#environment-variables) :
//   BREVO_API_KEY  (obligatoire, secret) — sans elle : réponse 503, jamais de faux « ok »
//   BREVO_LIST_ID  (facultatif, défaut 2)
//   BREVO_SENDER   (facultatif, défaut jeremy@maprimeadapt-idf.fr ; DOIT être un expéditeur validé dans Brevo,
//                  sinon Brevo accepte l'appel puis rejette l'e-mail : « sender … is not valid », journal du 05/12/2026)
//   NOTIF_EMAIL    (facultatif, défaut contact@maprimeadapt-idf.fr ; destinataire des notifications)
//
// Réponses :
//   200 { ok:true }                       e-mail de notification accepté par Brevo
//   400 { error }                         données invalides
//   429 { error }                         trop de soumissions
//   502 { error, code:'brevo_error' }     Brevo injoignable ou en erreur
//   503 { error, code:'not_configured' }  clé Brevo absente
// Un envoi de formulaire HTML classique (sans JavaScript) reçoit une redirection
// 303 vers /merci.html en cas de succès, sinon une page d'erreur lisible.
//
// Journal : console.error sans aucune donnée personnelle (ni nom, ni téléphone,
// ni e-mail, ni contenu) ; seulement la page d'origine et les statuts HTTP.

const PHONE_DISPLAY = '+33 6 04 43 34 20';
const PHONE_TEL = '+33604433420';
const ERROR_MESSAGE = `Votre demande n'a pas pu être envoyée. Appelez-nous au ${PHONE_DISPLAY} ou réessayez.`;

// Champs déjà traités explicitement (le reste est repris tel quel dans la notification).
const CORE_FIELDS = new Set(['prenom', 'nom', 'telephone', 'tel', 'cp', 'code_postal', 'situation', 'description', 'email', 'consent', 'website', '_subject', '_replyto', '_cc']);

function esc(s) {
  return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function sanitize(s, max=100) { return String(s||'').trim().slice(0, max); }
function isValidPhone(p) { return /^[\d\s+().-]{7,20}$/.test(p); }
function isValidCP(cp) { return /^\d{5}$/.test(cp); }
function isValidEmail(e) { return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(e); }

// Rate limit simple via KV ou headers IP (best-effort sans KV)
const ipHits = new Map();
function rateLimit(ip) {
  const now = Date.now();
  const e = ipHits.get(ip) || { n:0, reset: now+3600000 };
  if(now > e.reset) { e.n=0; e.reset=now+3600000; }
  e.n++; ipHits.set(ip, e);
  return e.n > 5;
}

// Page d'origine, pour le journal : chemin seulement, jamais de paramètres.
function originPath(body, request) {
  const raw = (body && (body.page || body.source)) || request.headers.get('referer') || '';
  try { return new URL(String(raw), 'https://maprimeadapt-idf.fr').pathname.slice(0, 120); }
  catch { return String(raw).slice(0, 120); }
}

function log(msg, page) {
  console.error(`[api/lead] ${msg}${page ? ` (page : ${page})` : ''}`);
}

async function readBody(request) {
  const type = (request.headers.get('content-type') || '').toLowerCase();
  if (type.includes('application/x-www-form-urlencoded') || type.includes('multipart/form-data')) {
    const form = await request.formData();
    const out = {};
    for (const [k, v] of form.entries()) if (typeof v === 'string') out[k] = v;
    return { body: out, isHtmlForm: true };
  }
  return { body: await request.json(), isHtmlForm: false };
}

export async function onRequestPost({ request, env }) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  let isHtmlForm = false;
  const reply = (status, payload) => isHtmlForm ? htmlReply(status, payload) : json(status, payload, request);

  if(rateLimit(ip)) {
    return json(429, { error:'Trop de soumissions, réessayez dans une heure.' }, request);
  }

  let body;
  try { ({ body, isHtmlForm } = await readBody(request)); }
  catch { return json(400, { error:'JSON invalide' }, request); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error:'JSON invalide' }, request);

  // Flexible field mapping (legacy + new format)
  let prenom    = sanitize(body.prenom || '', 50);
  let nom       = sanitize(body.nom || '', 50);
  let telephone = sanitize(body.telephone || body.tel || '', 20);
  let cp        = sanitize(body.cp || body.code_postal || '', 5);
  let situation = sanitize(body.situation || body.description || '', 100);
  const email   = sanitize(body.email || '', 120);
  const page    = originPath(body, request);

  // If only 'nom' provided and it looks like "Prénom Nom", split it
  if(nom && !prenom && nom.includes(' ')) {
    const parts = nom.trim().split(/\s+/);
    prenom = parts[0];
    nom = parts.slice(1).join(' ');
  }

  // Téléphone (demandes de rappel) ou e-mail (newsletter, guide) : au moins l'un des deux.
  if(!telephone && !email)         return reply(400, { error:'Téléphone requis' });
  if(telephone && !isValidPhone(telephone)) return reply(400, { error:'Téléphone invalide' });
  if(!telephone && !isValidEmail(email))    return reply(400, { error:'E-mail invalide' });
  if(cp && !isValidCP(cp))         return reply(400, { error:'Code postal invalide (5 chiffres)' });

  // Champs complémentaires (page d'origine, commune, message, profil…) repris dans la notification.
  const extras = [];
  for (const [k, v] of Object.entries(body)) {
    if (CORE_FIELDS.has(k) || extras.length >= 20) continue;
    if (v === null || v === undefined || typeof v === 'object') continue;
    const val = sanitize(v, k === 'message' ? 3000 : 300);
    if (val) extras.push([sanitize(k, 40), val]);
  }

  const BREVO_KEY  = env && env.BREVO_API_KEY;
  if(!BREVO_KEY) {
    log('BREVO_API_KEY absente : lead NON transmis, réponse 503', page);
    return reply(503, { error: ERROR_MESSAGE, code:'not_configured' });
  }
  const LIST_ID    = parseInt(env.BREVO_LIST_ID || '2', 10) || 2;
  const SENDER     = env.BREVO_SENDER     || 'jeremy@maprimeadapt-idf.fr';
  const NOTIF      = env.NOTIF_EMAIL      || 'contact@maprimeadapt-idf.fr';
  const headers = { 'api-key': BREVO_KEY, 'Content-Type':'application/json', 'Accept':'application/json' };

  // 1) Ajout du contact (utile mais non bloquant : le lead part quand même par e-mail).
  try {
    const r = await fetch('https://api.brevo.com/v3/contacts', {
      method:'POST', headers,
      body: JSON.stringify({
        email: isValidEmail(email) ? email : `${telephone.replace(/\D/g,'')}@noemail.local`,
        firstName: prenom, lastName: nom,
        attributes: { TELEPHONE: telephone, CODE_POSTAL: cp, SITUATION: situation },
        listIds: [LIST_ID], updateEnabled: true,
      })
    });
    if (!r.ok && r.status !== 204) log(`Brevo contacts a répondu ${r.status}`, page);
  } catch {
    log('Brevo contacts injoignable', page);
  }

  // 2) E-mail de notification interne : c'est lui qui fait foi pour le succès.
  const extraHtml = extras.map(([k, v]) => `<br>${esc(k)} : ${esc(v).replace(/\n/g, '<br>')}`).join('');
  let notifStatus = 0;
  try {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method:'POST', headers,
      body: JSON.stringify({
        sender: { name:'MaPrimeAdapt Lead', email: SENDER },
        to: [{ email: NOTIF }],
        subject: 'Nouveau lead — ' + [prenom, nom].filter(Boolean).map(esc).join(' ') + (cp ? ` (${esc(cp)})` : ''),
        htmlContent: `<p><b>${esc(prenom)} ${esc(nom)}</b><br>📞 ${esc(telephone)}<br>📍 ${esc(cp)}`
          + (email ? `<br>✉️ ${esc(email)}` : '')
          + `<br>Situation : ${esc(situation)}<br>Page d'origine : ${esc(page || '-')}${extraHtml}</p>`,
      })
    });
    notifStatus = r.status;
  } catch {
    log('Brevo smtp/email injoignable : lead NON transmis, réponse 502', page);
    return reply(502, { error: ERROR_MESSAGE, code:'brevo_error' });
  }
  if (notifStatus < 200 || notifStatus >= 300) {
    log(`Brevo smtp/email a répondu ${notifStatus} : lead NON transmis, réponse 502`, page);
    return reply(502, { error: ERROR_MESSAGE, code:'brevo_error' });
  }

  if (isHtmlForm) {
    return new Response(null, { status: 303, headers: { 'Location': '/merci.html', 'Cache-Control': 'no-store' } });
  }
  return json(200, { ok:true }, request);
}

export async function onRequestOptions({ request }) {
  return new Response(null, { status:204, headers: corsHeaders(request) });
}

function corsHeaders(request) {
  const origin = request.headers.get('origin') || '';
  const allowed = ['https://maprimeadapt-idf.fr','https://www.maprimeadapt-idf.fr','https://maprimeadapt-idf.pages.dev','https://maprimeadapt-idf-git.pages.dev','http://localhost'];
  return {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin':  allowed.some(o => origin.startsWith(o)) ? origin : 'https://maprimeadapt-idf.fr',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function json(status, payload, request) {
  return new Response(JSON.stringify(payload), { status, headers: corsHeaders(request) });
}

// Réponse lisible pour un formulaire HTML envoyé sans JavaScript.
function htmlReply(status, payload) {
  const msg = status === 400 && payload.error ? `${payload.error}. ${ERROR_MESSAGE}` : ERROR_MESSAGE;
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Demande non envoyée</title></head>`
    + `<body style="font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 20px;line-height:1.6;color:#1f2937">`
    + `<h1 style="font-size:22px">Demande non envoyée</h1><p>${esc(msg)}</p>`
    + `<p><a href="tel:${PHONE_TEL}" style="font-weight:700">${PHONE_DISPLAY}</a></p>`
    + `<p><a href="/">Retour au site</a></p></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}
