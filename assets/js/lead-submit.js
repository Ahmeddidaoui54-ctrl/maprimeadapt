/* Envoi des leads vers /api/lead (Cloudflare Pages Function -> Brevo).
 * Règle : aucun succès affiché, aucune redirection vers /merci et aucun
 * événement GA4 « lead » si l'envoi échoue (erreur réseau ou statut non 2xx).
 *
 * API :
 *   MPALead.post(data)        -> Promise<boolean> (true seulement si 2xx et { ok:true })
 *   MPALead.showError(el)     affiche le message d'erreur (dans un <form>, sinon juste après el)
 *   MPALead.hideError(el)
 *   MPALead.ERROR_TEXT        texte brut (pour le chatbot)
 * Formulaires HTML : <form action="/api/lead" method="POST" data-mpa-lead> est
 * intercepté et envoyé en JSON ; succès -> /merci.html (ou data-mpa-lead-success),
 * après appel facultatif de window[data-mpa-lead-onsuccess](form) (suivi GA4 par ex.).
 */
(function () {
  'use strict';
  var PHONE_DISPLAY = '+33 6 04 43 34 20';
  var PHONE_TEL = '+33604433420';
  var ERROR_TEXT = "Votre demande n'a pas pu être envoyée. Appelez-nous au " + PHONE_DISPLAY + ' ou réessayez.';

  function post(data) {
    var payload = {};
    for (var k in data) if (Object.prototype.hasOwnProperty.call(data, k)) payload[k] = data[k];
    if (!payload.page) payload.page = window.location.pathname;
    return fetch('/api/lead', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (r) {
      if (!r.ok) return false;
      return r.json().then(function (j) { return !!(j && j.ok === true); }, function () { return false; });
    }, function () { return false; });
  }

  function errorBox(anchor) {
    var host = anchor && anchor.tagName === 'FORM' ? anchor : (anchor && anchor.parentNode);
    if (!host) return null;
    var box = host.querySelector(':scope > .mpa-lead-error');
    if (!box) {
      box = document.createElement('div');
      box.className = 'mpa-lead-error';
      box.setAttribute('role', 'alert');
      box.style.cssText = 'width:100%;box-sizing:border-box;margin:14px 0 0;padding:12px 14px;border-radius:8px;background:#fef2f2;border:1px solid #fca5a5;color:#991b1b;font-size:15px;line-height:1.5;text-align:left;font-weight:500';
      box.appendChild(document.createTextNode("Votre demande n'a pas pu être envoyée. Appelez-nous au "));
      var a = document.createElement('a');
      a.href = 'tel:' + PHONE_TEL;
      a.textContent = PHONE_DISPLAY;
      a.style.cssText = 'color:#991b1b;font-weight:700;text-decoration:underline;white-space:nowrap';
      box.appendChild(a);
      box.appendChild(document.createTextNode(' ou réessayez.'));
      if (anchor.tagName === 'FORM') anchor.appendChild(box);
      else anchor.insertAdjacentElement('afterend', box);
    }
    return box;
  }

  function showError(anchor) {
    var box = errorBox(anchor);
    if (box) { box.hidden = false; try { box.scrollIntoView({ block: 'nearest' }); } catch (_) {} }
  }

  function hideError(anchor) {
    var host = anchor && anchor.tagName === 'FORM' ? anchor : (anchor && anchor.parentNode);
    var box = host && host.querySelector(':scope > .mpa-lead-error');
    if (box) box.hidden = true;
  }

  function bindForm(form) {
    if (form.__mpaLeadBound) return;
    form.__mpaLeadBound = true;
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var data = {};
      new FormData(form).forEach(function (v, k) { if (typeof v === 'string') data[k] = v; });
      if (data.website) return; // pot de miel anti-robot
      var btn = form.querySelector('[type="submit"]');
      if (btn) btn.disabled = true;
      hideError(form);
      post(data).then(function (ok) {
        if (ok) {
          var hook = form.getAttribute('data-mpa-lead-onsuccess');
          if (hook && typeof window[hook] === 'function') { try { window[hook](form); } catch (_) {} }
          window.location.href = form.getAttribute('data-mpa-lead-success') || '/merci.html';
          return;
        }
        if (btn) btn.disabled = false;
        showError(form);
      });
    });
  }

  function bindAll() {
    var forms = document.querySelectorAll('form[data-mpa-lead]');
    for (var i = 0; i < forms.length; i++) bindForm(forms[i]);
  }

  window.MPALead = { post: post, showError: showError, hideError: hideError, ERROR_TEXT: ERROR_TEXT, PHONE_DISPLAY: PHONE_DISPLAY, PHONE_TEL: PHONE_TEL };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindAll);
  else bindAll();
})();
