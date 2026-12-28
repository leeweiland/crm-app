// Protocol checkout payments (Handstand + Bodyweight Strength), all through
// the same PayPal account:
//   1. Apple Pay (Safari/iPhone) or Google Pay (Chrome/Android) -- one tap
//   2. Card number / expiry / CVC right on the page (PayPal Card Fields), no
//      PayPal window and no "create an account" step
//   3. The PayPal button for people who want to use their PayPal login
// Every method creates the order with {api}/order and charges it with
// {api}/capture, so the server side (paid order, app account, flows,
// refunds) is the same for all of them.
//
// PRAPay.mount({ api, valid, payload, total, onPaid, showErr })
//   valid()   -> true when name + email are filled (shows its own error)
//   payload() -> body for {api}/order
//   total()   -> current total in dollars (number)
//   onPaid(j) -> called with the capture response
(function () {
  const loadScript = (src) => new Promise((res, rej) => { const s = document.createElement('script'); s.src = src; s.async = true; s.onload = res; s.onerror = () => rej(new Error('load ' + src)); document.head.appendChild(s); });

  function mount(o) {
    const root = document.getElementById('pay-methods');
    if (!window.paypal) { o.showErr('Checkout is temporarily unavailable. Please email lee@pacificrimathletics.com.'); return; }
    let busy = false;
    const setBusy = (b) => { busy = b; root.classList.toggle('busy', b); };

    async function createOrder() {
      const r = await fetch(o.api + '/order', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o.payload()) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { o.showErr(j.error || 'Something went wrong.'); throw new Error(j.error || 'order failed'); }
      return j.id;
    }
    // { ok, j } -- j.retry means the card was declined.
    async function capture(id) {
      const r = await fetch(o.api + '/capture', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ orderID: id }) });
      const j = await r.json().catch(() => ({}));
      return { ok: r.ok, j };
    }
    function paid(j) {
      root.innerHTML = '<p class="center">Payment received. Taking you to your next step…</p>';
      o.onPaid(j);
    }

    // ── 2. Card fields ──────────────────────────────────────────────────
    const cardBox = document.getElementById('pay-card');
    let cardFields = null;
    try {
      cardFields = paypal.CardFields({
        createOrder,
        onApprove: async (data) => {
          const { ok, j } = await capture(data.orderID);
          setBusy(false);
          if (!ok) { o.showErr(j.error || 'The payment did not go through.'); return; }
          paid(j);
        },
        onError: () => { setBusy(false); o.showErr('The card payment did not go through. Please check the details or try another card.'); },
        style: {
          input: { 'font-size': '17px', 'font-family': 'Jost, Arial, sans-serif', color: '#ffffff', padding: '12px', 'background-color': '#15151b' },
          '.invalid': { color: '#ff6b6b' },
        },
      });
    } catch (e) { cardFields = null; }
    if (cardFields && cardFields.isEligible()) {
      cardFields.NumberField({ placeholder: 'Card number' }).render('#cf-number');
      cardFields.ExpiryField({ placeholder: 'MM / YY' }).render('#cf-expiry');
      cardFields.CVVField({ placeholder: 'CVC' }).render('#cf-cvv');
      document.getElementById('cf-pay').addEventListener('click', async () => {
        if (busy || !o.valid()) return;
        o.showErr('');
        const state = await cardFields.getState().catch(() => null);
        if (state && !state.isFormValid) { o.showErr('Please check your card number, expiry date and CVC.'); return; }
        setBusy(true);
        cardFields.submit().catch(() => { setBusy(false); o.showErr('The card payment did not go through. Please check the details or try another card.'); });
      });
      cardBox.hidden = false;
    }

    // ── 3. PayPal button ────────────────────────────────────────────────
    // Without card fields this falls back to the old buttons (PayPal + card).
    paypal.Buttons({
      ...(cardBox.hidden ? {} : { fundingSource: paypal.FUNDING.PAYPAL }),
      style: { layout: 'vertical', color: 'gold', shape: 'rect', label: 'paypal', height: 48 },
      onClick: (data, actions) => o.valid() ? actions.resolve() : actions.reject(),
      createOrder,
      onApprove: async (data, actions) => {
        const { ok, j } = await capture(data.orderID);
        if (j.retry) return actions.restart();
        if (!ok) { o.showErr(j.error || 'The payment did not go through.'); return; }
        paid(j);
      },
      onError: () => o.showErr('The payment did not go through. Please try again or use another card.'),
    }).render('#paypal-buttons');

    // ── 1. Apple Pay / Google Pay ───────────────────────────────────────
    const express = document.getElementById('pay-express');
    const showExpress = () => { express.hidden = false; };

    // Apple Pay: Safari on Apple devices, once the domain is registered with
    // PayPal (Apple checks the domain on every payment).
    if (window.ApplePaySession && ApplePaySession.canMakePayments && ApplePaySession.canMakePayments() && paypal.Applepay) {
      (async () => {
        const applepay = paypal.Applepay();
        const cfg = await applepay.config();
        if (!cfg.isEligible) return;
        await loadScript('https://applepay.cdn-apple.com/jsapi/1.latest/apple-pay-sdk.js').catch(() => {});
        const btn = document.createElement('apple-pay-button');
        btn.setAttribute('buttonstyle', 'black'); btn.setAttribute('type', 'buy'); btn.setAttribute('locale', 'en-US');
        btn.className = 'xp-btn';
        btn.addEventListener('click', () => {
          if (busy || !o.valid()) return;
          o.showErr('');
          const amount = o.total().toFixed(2);
          const req = {
            countryCode: cfg.countryCode, currencyCode: 'USD',
            merchantCapabilities: cfg.merchantCapabilities, supportedNetworks: cfg.supportedNetworks,
            requiredBillingContactFields: ['postalAddress'],
            total: { label: 'Pacific Rim Athletics', amount, type: 'final' },
          };
          const session = new ApplePaySession(4, req);
          let result = null;
          session.onvalidatemerchant = (e) => {
            applepay.validateMerchant({ validationUrl: e.validationURL })
              .then(v => session.completeMerchantValidation(v.merchantSession))
              .catch(() => { session.abort(); o.showErr('Apple Pay is not available right now. Please pay with your card below.'); });
          };
          session.onpaymentmethodselected = () => session.completePaymentMethodSelection({ newTotal: req.total });
          session.onpaymentauthorized = async (e) => {
            try {
              const id = await createOrder();
              await applepay.confirmOrder({ orderId: id, token: e.payment.token, billingContact: e.payment.billingContact });
              const { ok, j } = await capture(id);
              if (!ok) throw Object.assign(new Error(j.error || 'declined'), { shown: j.error });
              result = j;
              session.completePayment(ApplePaySession.STATUS_SUCCESS);
              paid(result);
            } catch (err) {
              session.completePayment(ApplePaySession.STATUS_FAILURE);
              o.showErr(err.shown || 'Apple Pay did not go through. Please try again or pay with your card below.');
            }
          };
          session.begin();
        });
        document.getElementById('xp-apple').appendChild(btn);
        showExpress();
      })().catch(() => {});
    }

    // Google Pay: Chrome/Android with a saved card.
    if (paypal.Googlepay) {
      (async () => {
        await loadScript('https://pay.google.com/gp/p/js/pay.js');
        // Inside the Framer page this runs in a srcdoc frame, whose
        // location.origin is "null", so PayPal sends no merchantOrigin and its
        // Google Pay config call fails (400). Fill in the real site's host.
        if (location.origin === 'null' && !window.__praGpFetch) {
          const host = ((location.ancestorOrigins && location.ancestorOrigins[0]) || document.referrer || '').split('//')[1];
          const of = window.fetch;
          window.__praGpFetch = true;
          if (host) window.fetch = function (u, opt) {
            if (/GetGooglePayConfig/.test(String(u)) && opt && typeof opt.body === 'string') {
              try { const b = JSON.parse(opt.body); b.variables = b.variables || {}; if (!b.variables.merchantOrigin) b.variables.merchantOrigin = host.split('/')[0]; opt = Object.assign({}, opt, { body: JSON.stringify(b) }); } catch (e) {}
            }
            return of.call(this, u, opt);
          };
        }
        const googlepay = paypal.Googlepay();
        const cfg = await googlepay.config();
        if (!cfg.isEligible) return;
        let result = null;
        const client = new google.payments.api.PaymentsClient({
          environment: 'PRODUCTION',
          paymentDataCallbacks: {
            onPaymentAuthorized: async (pd) => {
              try {
                const id = await createOrder();
                const { status } = await googlepay.confirmOrder({ orderId: id, paymentMethodData: pd.paymentMethodData });
                if (status === 'PAYER_ACTION_REQUIRED') await googlepay.initiatePayerAction({ orderId: id });
                const { ok, j } = await capture(id);
                if (!ok) throw Object.assign(new Error(j.error || 'declined'), { shown: j.error });
                result = j;
                return { transactionState: 'SUCCESS' };
              } catch (err) {
                if (err.shown) o.showErr(err.shown);
                return { transactionState: 'ERROR', error: { intent: 'PAYMENT_AUTHORIZATION', message: err.shown || 'The payment did not go through. Please try another card.', reason: 'PAYMENT_DATA_INVALID' } };
              }
            },
          },
        });
        const ready = await client.isReadyToPay({ apiVersion: 2, apiVersionMinor: 0, allowedPaymentMethods: cfg.allowedPaymentMethods });
        if (!ready.result) return;
        const btn = client.createButton({
          buttonColor: 'black', buttonType: 'buy', buttonSizeMode: 'fill', buttonRadius: 6,
          onClick: () => {
            if (busy || !o.valid()) return;
            o.showErr('');
            client.loadPaymentData({
              apiVersion: 2, apiVersionMinor: 0,
              allowedPaymentMethods: cfg.allowedPaymentMethods,
              merchantInfo: cfg.merchantInfo,
              transactionInfo: { currencyCode: 'USD', countryCode: cfg.countryCode || 'US', totalPriceStatus: 'FINAL', totalPrice: o.total().toFixed(2), totalPriceLabel: 'Total' },
              callbackIntents: ['PAYMENT_AUTHORIZATION'],
            }).then(() => { if (result) paid(result); }).catch(() => {});
          },
        });
        btn.classList.add('xp-btn');
        document.getElementById('xp-google').appendChild(btn);
        showExpress();
      })().catch(() => {});
    }
  }
  window.PRAPay = { mount };
})();
