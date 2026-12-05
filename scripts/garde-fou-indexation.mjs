#!/usr/bin/env node
// Garde-fou d'indexation pour le site statique maprimeadapt-idf.fr (Cloudflare Pages).
// Inspiré de scripts/garde-fou-indexation.mjs du dépôt vtc-platform, adapté au statique.
//
//   node scripts/garde-fou-indexation.mjs                         (production : https://www.maprimeadapt-idf.fr)
//   node scripts/garde-fou-indexation.mjs --base http://127.0.0.1:8788   (aperçu local : npx wrangler pages dev .)
//   node scripts/garde-fou-indexation.mjs --offline               (contrôles locaux seulement)
//
// Derrière un proxy HTTP(S) : NODE_USE_ENV_PROXY=1 node scripts/garde-fou-indexation.mjs (Node >= 22.21).
//
// Contrôles locaux (dépôt) :
//   1. _redirects : pas de règle de domaine (https://…), statuts autorisés seulement (200, 301, 302, 303,
//      307, 308), pas de règle « /x /x.html 200 » (boucle 308 sur Cloudflare Pages), aucune règle statique
//      après la première règle à « * » (sinon elle compte comme dynamique), au plus 100 règles dynamiques.
//   2. Chaque URL des sitemaps locaux (sitemap.xml, sitemap-pac.xml) est sur l'hôte canonique www.
// Contrôles distants (production ou --base) :
//   3. Aucune <loc> du sitemap de production ne disparaît du sitemap local (un ajout reste permis).
//   4. Chaque URL du sitemap local répond 200 SANS redirection (une redirection ou une boucle = FAIL).
//   5. Page HTML : canonical présente et auto-référente, pas de noindex (meta robots ou X-Robots-Tag),
//      <title> et <h1> présents.
//   6. Les URL non HTML (xml, txt) dans un sitemap sont signalées (WARN) : un sitemap liste des pages.
//
// Codes de sortie : 0 OK · 1 FAIL. Zéro dépendance.
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://www.maprimeadapt-idf.fr";
const SITEMAPS = ["sitemap.xml", "sitemap-pac.xml"];
const STATUTS = new Set(["200", "301", "302", "303", "307", "308"]);

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const BASE = (opt("--base") || SITE).replace(/\/$/, "");
const OFFLINE = args.includes("--offline");

let FAIL = 0;
let WARN = 0;
const ok = (m) => console.log(`  OK   ${m}`);
const warn = (m) => { console.log(`  WARN ${m}`); WARN++; };
const bad = (m) => { console.log(`  FAIL ${m}`); FAIL = 1; };
const liste = (a, max = 20) => a.slice(0, max).map((l) => `\n        ${l}`).join("") + (a.length > max ? `\n        … et ${a.length - max} autre(s)` : "");

const decodeXml = (s) => s.replace(/&amp;/g, "&").replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const locs = (xml) => [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)].map((m) => decodeXml(m[1]));
const chemin = (u) => { try { return new URL(u).pathname; } catch { return u; } };

function attrs(tag) {
  const o = {};
  for (const m of tag.matchAll(/([a-zA-Z:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) o[m[1].toLowerCase()] = m[3] ?? m[4];
  return o;
}
function lirePage(html) {
  const out = { canonicals: [], noindex: false, title: "", h1: "" };
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    if ((a.rel || "").toLowerCase().split(/\s+/).includes("canonical")) out.canonicals.push(a.href ?? "");
  }
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const n = (a.name || "").toLowerCase();
    if ((n === "robots" || n === "googlebot") && /\b(noindex|none)\b/i.test(a.content || "")) out.noindex = true;
  }
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  out.title = t ? t[1].replace(/\s+/g, " ").trim() : "";
  const h = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  out.h1 = h ? h[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "";
  return out;
}

// ---------- 1. _redirects ----------
console.log("1. _redirects (règles Cloudflare Pages)");
const redirectsFile = join(ROOT, "_redirects");
if (!existsSync(redirectsFile)) {
  warn("_redirects absent");
} else {
  const lignes = readFileSync(redirectsFile, "utf8").split("\n");
  const domaine = [], statut = [], boucle = [], statiqueApresDyn = [];
  let dyn = 0, vuDyn = false;
  lignes.forEach((brut, i) => {
    const l = brut.trim();
    if (!l || l.startsWith("#")) return;
    const [src, dest, code = "302"] = l.split(/\s+/);
    const n = `ligne ${i + 1} : ${l}`;
    if (/^https?:\/\//i.test(src)) { domaine.push(n); return; }
    if (!STATUTS.has(code.replace(/!$/, ""))) { statut.push(n); return; }
    const estDyn = src.includes("*") || /\/:[A-Za-z]/.test(src);
    if (estDyn) { vuDyn = true; dyn++; } else if (vuDyn) { statiqueApresDyn.push(n); dyn++; }
    if (code === "200" && dest && dest.endsWith(".html") && dest.slice(0, -5) === src) boucle.push(n);
  });
  domaine.length ? bad(`règle(s) de domaine, non prises en charge par _redirects (Redirect Rules du tableau de bord à la place) :${liste(domaine)}`) : ok("aucune règle de domaine");
  statut.length ? bad(`statut(s) non pris en charge (200, 301, 302, 303, 307, 308 seulement) :${liste(statut)}`) : ok("statuts valides");
  boucle.length ? bad(`réécriture(s) « /x /x.html 200 » : boucle 308 sur Cloudflare Pages :${liste(boucle)}`) : ok("aucune réécriture en boucle « /x /x.html 200 »");
  statiqueApresDyn.length ? bad(`règle(s) statique(s) après une règle à « * » (comptées comme dynamiques) :${liste(statiqueApresDyn)}`) : ok("règles statiques avant les règles dynamiques");
  dyn > 100 ? bad(`${dyn} règles dynamiques (> 100) : les suivantes sont ignorées`) : ok(`${dyn} règle(s) dynamique(s) (limite 100)`);
}

// ---------- 2. sitemaps locaux ----------
console.log("2. Sitemaps locaux");
const localLocs = [];
for (const f of SITEMAPS) {
  const p = join(ROOT, f);
  if (!existsSync(p)) { warn(`${f} absent du dépôt`); continue; }
  const l = locs(readFileSync(p, "utf8"));
  localLocs.push(...l);
  ok(`${f} : ${l.length} URL`);
}
const horsHote = localLocs.filter((u) => !u.startsWith(SITE + "/"));
horsHote.length ? bad(`URL hors de l'hôte canonique ${SITE} :${liste(horsHote)}`) : ok(`toutes les URL sont sur ${SITE}`);
const uniques = [...new Set(localLocs)];
if (uniques.length !== localLocs.length) warn(`${localLocs.length - uniques.length} URL en double entre les sitemaps`);

if (OFFLINE) {
  console.log("\n--offline : contrôles distants sautés.");
  console.log(FAIL ? "\nRÉSULTAT : FAIL" : `\nRÉSULTAT : OK (${WARN} avertissement(s))`);
  process.exit(FAIL);
}

// ---------- accès réseau ----------
async function get(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 20000);
  try {
    const r = await fetch(url, { redirect: "manual", signal: ctrl.signal, headers: { "user-agent": "garde-fou-indexation/1.0" } });
    const body = r.status === 200 ? await r.text() : "";
    return { status: r.status, location: r.headers.get("location") || "", xrobots: r.headers.get("x-robots-tag") || "", type: r.headers.get("content-type") || "", body };
  } finally { clearTimeout(t); }
}
const versBase = (u) => BASE + chemin(u);

// ---------- 3. sitemap de production vs local ----------
console.log(`3. Sitemap de production (${SITE}) comparé au sitemap local`);
try {
  const prodLocs = [];
  for (const f of SITEMAPS) {
    const r = await get(`${SITE}/${f}`);
    if (r.status !== 200) { warn(`${SITE}/${f} répond ${r.status}`); continue; }
    prodLocs.push(...locs(r.body));
  }
  const localSet = new Set(localLocs);
  const disparues = [...new Set(prodLocs)].filter((u) => !localSet.has(u));
  const ajouts = uniques.filter((u) => !prodLocs.includes(u));
  disparues.length ? bad(`${disparues.length} URL du sitemap de production absente(s) du sitemap local :${liste(disparues)}`) : ok(`aucune URL de production retirée (${prodLocs.length} en production)`);
  if (ajouts.length) ok(`${ajouts.length} URL ajoutée(s) localement :${liste(ajouts, 10)}`);
} catch (e) {
  warn(`production injoignable (${e.message}) : comparaison sautée`);
}

// ---------- 4-6. chaque URL du sitemap local ----------
console.log(`4-6. Chaque URL du sitemap local, servie par ${BASE}`);
const erreurs = { statut: [], canonical: [], noindex: [], title: [], h1: [] };
const nonHtml = [];
let nOk = 0;
for (const u of uniques) {
  let r;
  try { r = await get(versBase(u)); } catch (e) { erreurs.statut.push(`${u} → erreur réseau (${e.message})`); continue; }
  if (r.status !== 200) {
    const boucle = r.location && chemin(new URL(r.location, BASE).href) === chemin(u) ? " (BOUCLE)" : "";
    erreurs.statut.push(`${u} → ${r.status}${r.location ? ` vers ${r.location}` : ""}${boucle}`);
    continue;
  }
  if (!/text\/html/i.test(r.type)) { nonHtml.push(`${u} (${r.type.split(";")[0]})`); continue; }
  const p = lirePage(r.body);
  const attendu = SITE + chemin(u);
  const avant = Object.values(erreurs).reduce((n, a) => n + a.length, 0);
  if (p.canonicals.length !== 1) erreurs.canonical.push(`${u} → ${p.canonicals.length} canonical`);
  else if (p.canonicals[0].replace(/\/$/, "") !== attendu.replace(/\/$/, "")) erreurs.canonical.push(`${u} → canonical ${p.canonicals[0]}`);
  if (p.noindex || /\b(noindex|none)\b/i.test(r.xrobots)) erreurs.noindex.push(u);
  if (!p.title) erreurs.title.push(u);
  if (!p.h1) erreurs.h1.push(u);
  if (Object.values(erreurs).reduce((n, a) => n + a.length, 0) === avant) nOk++;
}
erreurs.statut.length ? bad(`${erreurs.statut.length} URL ne répondent pas 200 directement :${liste(erreurs.statut, 80)}`) : ok("toutes les URL répondent 200 sans redirection");
erreurs.canonical.length ? bad(`${erreurs.canonical.length} canonical absente(s), multiple(s) ou non auto-référente(s) :${liste(erreurs.canonical, 80)}`) : ok("canonical auto-référente partout");
erreurs.noindex.length ? bad(`${erreurs.noindex.length} URL du sitemap en noindex :${liste(erreurs.noindex)}`) : ok("aucun noindex dans le sitemap");
erreurs.title.length ? bad(`<title> absent :${liste(erreurs.title)}`) : ok("<title> présent partout");
erreurs.h1.length ? bad(`<h1> absent :${liste(erreurs.h1)}`) : ok("<h1> présent partout");
if (nonHtml.length) warn(`${nonHtml.length} URL non HTML dans le sitemap :${liste(nonHtml)}`);
console.log(`  ${nOk} page(s) HTML conformes sur ${uniques.length} URL.`);

console.log(FAIL ? "\nRÉSULTAT : FAIL" : `\nRÉSULTAT : OK (${WARN} avertissement(s))`);
process.exit(FAIL);
