const test = require('node:test');
const assert = require('node:assert/strict');
const orangeMoney = require('../src/Services/orange-money.service');

test('Orange Money WebPay authenticates, starts a payment, and verifies its status', async (t) => {
  const keys = [
    'ORANGE_MONEY_CLIENT_ID',
    'ORANGE_MONEY_CLIENT_SECRET',
    'ORANGE_MONEY_MERCHANT_KEY',
    'ORANGE_MONEY_API_BASE_URL',
    'ORANGE_MONEY_TOKEN_URL',
    'ORANGE_MONEY_WEBPAY_SEGMENT',
    'ORANGE_MONEY_CURRENCY',
    'ORANGE_MONEY_SUBSCRIPTION_KEY',
  ];
  const originalEnvironment = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const originalFetch = global.fetch;
  const requests = [];
  Object.assign(process.env, {
    ORANGE_MONEY_CLIENT_ID: 'test-client',
    ORANGE_MONEY_CLIENT_SECRET: 'test-secret',
    ORANGE_MONEY_MERCHANT_KEY: 'test-merchant',
    ORANGE_MONEY_API_BASE_URL: 'https://orange.example',
    ORANGE_MONEY_TOKEN_URL: 'https://orange.example/oauth/v3/token',
    ORANGE_MONEY_WEBPAY_SEGMENT: 'dev',
    ORANGE_MONEY_CURRENCY: 'MGA',
    ORANGE_MONEY_SUBSCRIPTION_KEY: '',
  });
  t.after(() => {
    orangeMoney.resetAccessTokenCache();
    global.fetch = originalFetch;
    for (const key of keys) {
      if (originalEnvironment[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnvironment[key];
    }
  });

  global.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    if (String(url).endsWith('/oauth/v3/token')) {
      return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), { status: 200 });
    }
    if (String(url).endsWith('/webpayment')) {
      return new Response(JSON.stringify({
        pay_token: 'pay-token',
        notif_token: 'notification-token',
        payment_url: 'https://webpayment.orange.example/checkout',
      }), { status: 201 });
    }
    return new Response(JSON.stringify({ status: 'SUCCESS', order_id: 'ORDER-1', txnid: 'TX-1' }), { status: 200 });
  };

  const payment = await orangeMoney.initiatePayment({
    orderId: 'ORDER-1',
    amount: 12500,
    reference: 'ORDER-1',
    description: 'Contrat',
    returnUrl: 'https://app.example/payment-return',
    cancelUrl: 'https://app.example/payment-return',
    notificationUrl: 'https://api.example/api/payments/orange-money/notification',
  });
  assert.deepEqual(payment, {
    payToken: 'pay-token',
    notificationToken: 'notification-token',
    paymentUrl: 'https://webpayment.orange.example/checkout',
  });
  assert.equal(requests[1].url, 'https://orange.example/orange-money-webpay/dev/v1/webpayment');
  assert.equal(JSON.parse(requests[1].options.body).amount, 12500);
  assert.equal(requests[1].options.headers.Authorization, 'Bearer test-access-token');

  const status = await orangeMoney.getTransactionStatus({
    orderId: 'ORDER-1',
    amount: 12500,
    payToken: 'pay-token',
  });
  assert.deepEqual(status, { status: 'SUCCESS', transactionId: 'TX-1' });
  assert.equal(requests[2].url, 'https://orange.example/orange-money-webpay/dev/v1/transactionstatus');
  assert.equal(requests.filter((request) => request.url.endsWith('/oauth/v3/token')).length, 1);
});

test('Orange Money WebPay rejects a provider status with a mismatched amount', async (t) => {
  const keys = ['ORANGE_MONEY_CLIENT_ID', 'ORANGE_MONEY_CLIENT_SECRET', 'ORANGE_MONEY_MERCHANT_KEY'];
  const originalEnvironment = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const originalFetch = global.fetch;
  Object.assign(process.env, {
    ORANGE_MONEY_CLIENT_ID: 'test-client',
    ORANGE_MONEY_CLIENT_SECRET: 'test-secret',
    ORANGE_MONEY_MERCHANT_KEY: 'test-merchant',
  });
  t.after(() => {
    orangeMoney.resetAccessTokenCache();
    global.fetch = originalFetch;
    for (const key of keys) {
      if (originalEnvironment[key] === undefined) delete process.env[key];
      else process.env[key] = originalEnvironment[key];
    }
  });
  orangeMoney.resetAccessTokenCache();

  global.fetch = async (url) => new Response(
    JSON.stringify(String(url).endsWith('/oauth/v3/token')
      ? { access_token: 'test-access-token', expires_in: 3600 }
      : { status: 'SUCCESS', amount: 1 }),
    { status: 200 },
  );
  await assert.rejects(
    orangeMoney.getTransactionStatus({ orderId: 'ORDER-1', amount: 12500, payToken: 'pay-token' }),
    /montant confirmé par Orange Money ne correspond pas/,
  );
});
