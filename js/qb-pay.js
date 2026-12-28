/**
 * qb-pay.js — card payment through QuickBooks Payments.
 *
 * Used only when /api/config says payments.provider is "quickbooks"; otherwise
 * checkout keeps going to Stripe Checkout as before.
 *
 * The card number goes straight from this page to Intuit, which hands back a
 * one-time token. Only that token is sent to our server (/api/qb/charge), so
 * card details never touch the site's own server or database.
 *
 *   await QBPay.provider()                      → 'stripe' | 'quickbooks'
 *   await QBPay.pay({ body, headers, amountLabel, expectedTotal, cardholderName })
 *     → { ok: true, order_id, test } | { cancelled: true }
 *     | { error, off_menu?, menu_closed?, total_changed? }  (cart problems the page should handle)
 *     | { error, charged: true } | { error, uncertain: true }  (money may have moved)
 *
 *   expectedTotal (cents) is the total the customer was shown; the server
 *   refuses to charge a different amount.
 */
(function () {
  var configPromise = null;
  function payments() {
    if (!configPromise) {
      configPromise = fetch('/api/config?payments=1')
        .then(function (r) { return r.ok ? r.json() : {}; })
        .then(function (c) { return c.payments || { provider: 'stripe' }; })
        .catch(function () { return { provider: 'stripe' }; });
    }
    return configPromise;
  }

  var STYLE = '' +
    '.qbp-overlay{position:fixed;inset:0;z-index:10000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:1rem}' +
    '.qbp-modal{background:var(--farm-cream,#FAF0E6);border-radius:12px;padding:1.5rem;max-width:400px;width:100%;max-height:92vh;overflow-y:auto;overflow-x:hidden;box-sizing:border-box;box-shadow:0 8px 32px rgba(0,0,0,.25);font-family:var(--font-body);color:var(--earth-brown,#4E3E33)}' +
    '.qbp-modal h3{font-family:var(--font-display);font-size:1.25rem;font-weight:600;margin:0 0 .25rem}' +
    '.qbp-amount{font-size:.95rem;margin:0 0 1rem;color:var(--earth-mid,#6E5E50)}' +
    '.qbp-test{background:rgba(213,176,123,.22);border:1px dashed #b88a3c;border-radius:8px;padding:.6rem .75rem;font-size:.8rem;line-height:1.4;margin-bottom:1rem}' +
    '.qbp-modal *{box-sizing:border-box}' +
    '.qbp-field{min-width:0;display:flex;flex-direction:column;gap:.25rem;margin-bottom:.75rem;font-size:.8rem;font-weight:600}' +
    '.qbp-field input{width:100%;min-width:0;font:inherit;font-size:1rem;font-weight:400;padding:.6rem .7rem;border:1px solid rgba(78,62,51,.3);border-radius:8px;background:#fff;color:inherit;min-height:44px}' +
    '.qbp-field input:focus{outline:2px solid var(--sage-dark,#6B847A);outline-offset:1px}' +
    '.qbp-field input:disabled{background:#f1e9df;color:#7a6c60;cursor:not-allowed}' +
    '.qbp-row{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(0,1fr) minmax(0,1.1fr);gap:.6rem}' +
    '.qbp-error{color:var(--berry-red,#9E3E3E);font-size:.85rem;min-height:1.2em;margin:.25rem 0 .5rem}' +
    '.qbp-actions{display:flex;gap:.75rem;margin-top:.5rem}' +
    '.qbp-actions button{flex:1;padding:.7rem 1rem;border-radius:8px;font:inherit;font-size:.95rem;font-weight:600;cursor:pointer;min-height:44px}' +
    '.qbp-cancel{border:1px solid var(--sage-dark,#6B847A);background:transparent;color:var(--sage-dark,#6B847A)}' +
    '.qbp-submit{border:none;background:var(--sage-dark,#6B847A);color:var(--farm-cream,#FAF0E6)}' +
    '.qbp-submit:disabled{opacity:.6;cursor:wait}' +
    '.qbp-secure{font-size:.75rem;color:var(--earth-mid,#6E5E50);text-align:center;margin-top:.85rem}';

  function injectStyle() {
    if (document.getElementById('qbp-style')) return;
    var s = document.createElement('style');
    s.id = 'qbp-style';
    s.textContent = STYLE;
    document.head.appendChild(s);
  }

  function digits(s) { return String(s || '').replace(/\D/g, ''); }

  function luhnOk(num) {
    var sum = 0, alt = false;
    for (var i = num.length - 1; i >= 0; i--) {
      var n = +num[i];
      if (alt) { n *= 2; if (n > 9) n -= 9; }
      sum += n; alt = !alt;
    }
    return num.length >= 13 && num.length <= 19 && sum % 10 === 0;
  }

  // "MM / YY" or "MM/YYYY" \u2192 { month: '07', year: '2028' } or null
  function parseExpiry(raw) {
    var d = digits(raw);
    if (d.length !== 4 && d.length !== 6) return null;
    var month = d.slice(0, 2);
    var year = d.length === 4 ? '20' + d.slice(2) : d.slice(2);
    var m = +month;
    if (m < 1 || m > 12) return null;
    var now = new Date();
    if (+year < now.getFullYear() || (+year === now.getFullYear() && m < now.getMonth() + 1)) return null;
    return { month: month, year: year };
  }

  function newAttemptId() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }

  function el(tag, attrs, text) {
    var e = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) { e.setAttribute(k, attrs[k]); });
    if (text) e.textContent = text;
    return e;
  }

  function field(label, attrs) {
    var wrap = el('label', { class: 'qbp-field' });
    wrap.appendChild(document.createTextNode(label));
    var input = el('input', attrs);
    wrap.appendChild(input);
    return { wrap: wrap, input: input };
  }

  async function tokenize(cfg, card) {
    var r = await fetch(cfg.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Request-Id': newAttemptId() },
      body: JSON.stringify({ card: card }),
    }).catch(function () { return null; });
    if (!r) throw new Error('Could not reach the card processor. Please check your connection and try again.');
    var data = await r.json().catch(function () { return {}; });
    if (!r.ok || !data.value) {
      var msg = data.errors && data.errors[0] && (data.errors[0].message || data.errors[0].detail);
      throw new Error(msg ? 'Please check your card details: ' + msg : 'Please check your card details and try again.');
    }
    return data.value;
  }

  function pay(opts) {
    opts = opts || {};
    return payments().then(function (cfg) {
      if (cfg.provider !== 'quickbooks') return { error: 'Card payments are not available right now.' };
      injectStyle();
      return new Promise(function (resolve) {
        var overlay = el('div', { class: 'qbp-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'qbp-title' });
        var modal = el('form', { class: 'qbp-modal', novalidate: '' });
        modal.appendChild(el('h3', { id: 'qbp-title' }, 'Pay by card'));
        if (opts.amountLabel) modal.appendChild(el('p', { class: 'qbp-amount' }, 'Total: ' + opts.amountLabel));
        if (cfg.environment === 'sandbox') {
          modal.appendChild(el('div', { class: 'qbp-test' },
            'TEST MODE \u2014 no real money moves and this order is marked TEST. ' +
            'Use card 4111 1111 1111 1111, any future date and any 3-digit CVC.'));
        }

        var name = field('Name on card', { autocomplete: 'cc-name', required: '', maxlength: '80' });
        var number = field('Card number', { autocomplete: 'cc-number', inputmode: 'numeric', required: '', maxlength: '23', placeholder: '1234 5678 9012 3456' });
        var row = el('div', { class: 'qbp-row' });
        var exp = field('Expires', { autocomplete: 'cc-exp', inputmode: 'numeric', required: '', maxlength: '7', placeholder: 'MM / YY' });
        var cvc = field('CVC', { autocomplete: 'cc-csc', inputmode: 'numeric', required: '', maxlength: '4' });
        var zip = field('ZIP', { autocomplete: 'postal-code', inputmode: 'numeric', required: '', maxlength: '10' });
        row.appendChild(exp.wrap); row.appendChild(cvc.wrap); row.appendChild(zip.wrap);
        var err = el('div', { class: 'qbp-error', role: 'alert' });
        var actions = el('div', { class: 'qbp-actions' });
        var cancelBtn = el('button', { type: 'button', class: 'qbp-cancel' }, 'Cancel');
        var submitBtn = el('button', { type: 'submit', class: 'qbp-submit' }, opts.amountLabel ? 'Pay ' + opts.amountLabel : 'Pay');
        actions.appendChild(cancelBtn); actions.appendChild(submitBtn);
        [name.wrap, number.wrap, row, err, actions].forEach(function (n) { modal.appendChild(n); });
        modal.appendChild(el('div', { class: 'qbp-secure' }, 'Card details go straight to QuickBooks Payments and are never stored by Bloomin\u2019 Acres.'));
        overlay.appendChild(modal);
        document.body.appendChild(overlay);
        if (opts.cardholderName) name.input.value = opts.cardholderName;
        (opts.cardholderName ? number.input : name.input).focus();

        number.input.addEventListener('input', function () {
          number.input.value = digits(number.input.value).slice(0, 19).replace(/(\d{4})(?=\d)/g, '$1 ');
        });
        exp.input.addEventListener('input', function (e) {
          var d = digits(exp.input.value).slice(0, 6);
          exp.input.value = d.length > 2 && e.inputType !== 'deleteContentBackward' ? d.slice(0, 2) + ' / ' + d.slice(2) : d;
        });
        cvc.input.addEventListener('input', function () { cvc.input.value = digits(cvc.input.value).slice(0, 4); });

        var busy = false;
        var locked = false;   // money may have moved: no more card edits, only "Check payment" / Close
        var pending = null;   // { body } of a request whose outcome we couldn't confirm
        var payLabel = opts.amountLabel ? 'Pay ' + opts.amountLabel : 'Pay';
        function close(result) {
          document.removeEventListener('keydown', onKey);
          overlay.remove();
          resolve(result);
        }
        function canLeave() { return !busy && !pending && !locked; }
        function onKey(e) { if (e.key === 'Escape' && canLeave()) close({ cancelled: true }); }
        document.addEventListener('keydown', onKey);
        cancelBtn.addEventListener('click', function () {
          if (busy) return;
          if (locked) { close({ error: err.textContent, charged: true }); return; }
          if (pending && !confirm('We still don\u2019t know if this payment went through. Leave anyway? Please check with us before paying again.')) return;
          close(pending ? { error: 'We couldn\u2019t confirm your payment. Please contact us before trying again.', uncertain: true } : { cancelled: true });
        });
        overlay.addEventListener('click', function (e) { if (e.target === overlay && canLeave()) close({ cancelled: true }); });

        function setInputsDisabled(on) {
          [name.input, number.input, exp.input, cvc.input, zip.input].forEach(function (i) { i.disabled = on; });
        }
        function setBusy(on, label) {
          busy = on;
          submitBtn.disabled = on; cancelBtn.disabled = on;
          if (on) submitBtn.textContent = label;
          else submitBtn.textContent = pending ? 'Check payment' : payLabel;
        }

        async function send(body) {
          setBusy(true, pending ? 'Checking payment\u2026' : 'Paying\u2026');
          var r = await fetch('/api/qb/charge', {
            method: 'POST',
            headers: Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {}),
            body: JSON.stringify(body),
          }).catch(function () { return null; });
          var data = r ? await r.json().catch(function () { return {}; }) : {};
          if (r && r.ok && data.ok) { close({ ok: true, order_id: data.order_id, test: !!data.test }); return; }
          var state = data.charge_state || 'uncertain'; // no answer at all = we don't know
          // While an earlier payment is unconfirmed, only Intuit's own answer
          // (paid / declined) or "contact us" may end the wait
          if (pending && state === 'not_charged') state = 'uncertain';

          if (state === 'charged') {
            // Paid but something went wrong: a person needs to sort it out
            pending = null; locked = true;
            setInputsDisabled(true);
            setBusy(false);
            submitBtn.style.display = 'none';
            cancelBtn.textContent = 'Close';
            err.textContent = data.error || 'Your payment went through but something went wrong. Please contact us before trying again.';
            return;
          }
          if (state === 'uncertain') {
            // Re-send exactly the same request (same attempt id and card token):
            // the processor answers with the original result, so no double charge
            pending = { body: body };
            setInputsDisabled(true);
            setBusy(false);
            err.textContent = data.error || 'We lost the connection, so we don\u2019t know yet if the payment went through. Tap \u201cCheck payment\u201d \u2014 you won\u2019t be charged twice.';
            return;
          }
          // Definitely not charged (or declined): the next try is a fresh attempt
          pending = null;
          setInputsDisabled(false);
          if (data.off_menu || data.menu_closed || data.total_changed || r.status === 401 ||
              (r.status === 400 && !/card/i.test(data.error || ''))) {
            // Basket problems go back to the page, which knows how to fix the cart
            close({ error: data.error || 'Please review your basket and try again.', off_menu: data.off_menu, menu_closed: data.menu_closed, total_changed: !!data.total_changed });
            return;
          }
          setBusy(false);
          err.textContent = data.error || 'The payment didn\u2019t go through. Please try again.';
        }

        modal.addEventListener('submit', async function (e) {
          e.preventDefault();
          if (busy || locked) return;
          err.textContent = '';
          if (pending) { await send(pending.body); return; }

          var cardNum = digits(number.input.value);
          var expiry = parseExpiry(exp.input.value);
          var cvcVal = digits(cvc.input.value);
          var zipVal = zip.input.value.trim();
          var nameVal = name.input.value.trim();
          if (!nameVal) { err.textContent = 'Please enter the name on the card.'; name.input.focus(); return; }
          if (!luhnOk(cardNum)) { err.textContent = 'That card number doesn\u2019t look right.'; number.input.focus(); return; }
          if (!expiry) { err.textContent = 'Please enter a valid expiry date (MM / YY).'; exp.input.focus(); return; }
          if (cvcVal.length < 3) { err.textContent = 'Please enter the 3 or 4 digit security code.'; cvc.input.focus(); return; }
          if (!/^\d{5}(-?\d{4})?$/.test(zipVal)) { err.textContent = 'Please enter your billing ZIP code.'; zip.input.focus(); return; }

          setBusy(true, 'Checking card\u2026');
          var token;
          try {
            token = await tokenize(cfg, {
              name: nameVal, number: cardNum, expMonth: expiry.month, expYear: expiry.year, cvc: cvcVal,
              address: { postalCode: zipVal, country: 'US' },
            });
          } catch (tokErr) {
            setBusy(false); err.textContent = tokErr.message; return;
          }
          var extra = { card_token: token, attempt_id: newAttemptId(), cardholder_name: nameVal };
          if (typeof opts.expectedTotal === 'number') extra.expected_total = opts.expectedTotal;
          await send(Object.assign({}, opts.body, extra));
        });
      });
    });
  }

  window.QBPay = {
    provider: function () { return payments().then(function (c) { return c.provider; }); },
    pay: pay,
  };
})();
