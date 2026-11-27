const ORANGE_API_BASE_URL = 'https://api.orange.com';
const ORANGE_TOKEN_URL = `${ORANGE_API_BASE_URL}/oauth/v3/token`;
const ORANGE_STATUSES = new Set(['INITIATED', 'PENDING', 'SUCCESS', 'FAILED', 'EXPIRED']);

let cachedAccessToken = null;
let cachedAccessTokenExpiresAt = 0;

class OrangeMoneyApiError extends Error {
  constructor(message, statusCode = 502) {
    super(message);
    this.name = 'OrangeMoneyApiError';
    this.status = statusCode;
    this.statusCode = statusCode;
  }
}

function getConfig() {
  const missing = [
    'ORANGE_MONEY_CLIENT_ID',
    'ORANGE_MONEY_CLIENT_SECRET',
    'ORANGE_MONEY_MERCHANT_KEY',
  ].filter((key) => !process.env[key]);
  if (missing.length) {
    throw new OrangeMoneyApiError(`Configuration Orange Money manquante : ${missing.join(', ')}.`, 503);
  }

  const environment = process.env.ORANGE_MONEY_WEBPAY_SEGMENT
    || (process.env.NODE_ENV === 'development' ? 'dev' : 'mg');
  if (!['mg', 'dev'].includes(environment)) {
    throw new OrangeMoneyApiError('ORANGE_MONEY_WEBPAY_SEGMENT doit être « mg » ou « dev ».', 503);
  }

  const apiBaseUrl = (process.env.ORANGE_MONEY_API_BASE_URL || ORANGE_API_BASE_URL).replace(/\/+$/, '');
  const tokenUrl = process.env.ORANGE_MONEY_TOKEN_URL || ORANGE_TOKEN_URL;
  for (const [name, value] of [['ORANGE_MONEY_API_BASE_URL', apiBaseUrl], ['ORANGE_MONEY_TOKEN_URL', tokenUrl]]) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw new OrangeMoneyApiError(`${name} doit être une URL valide.`, 503);
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
      throw new OrangeMoneyApiError(`${name} doit utiliser une URL HTTPS sans identifiants intégrés.`, 503);
    }
  }
  const currency = (process.env.ORANGE_MONEY_CURRENCY || 'MGA').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new OrangeMoneyApiError('ORANGE_MONEY_CURRENCY doit être un code devise de trois lettres.', 503);
  }

  return {
    clientId: process.env.ORANGE_MONEY_CLIENT_ID,
    clientSecret: process.env.ORANGE_MONEY_CLIENT_SECRET,
    merchantKey: process.env.ORANGE_MONEY_MERCHANT_KEY,
    subscriptionKey: process.env.ORANGE_MONEY_SUBSCRIPTION_KEY,
    currency,
    apiBaseUrl,
    tokenUrl,
    environment,
  };
}

async function readJsonResponse(response, operation) {
  const body = await response.text();
  let payload = {};
  if (body) {
    try {
      payload = JSON.parse(body);
    } catch {
      throw new OrangeMoneyApiError(`Réponse Orange Money illisible pendant ${operation}.`);
    }
  }
  if (!response.ok) {
    const message = typeof payload.message === 'string' ? payload.message : 'Erreur fournisseur.';
    throw new OrangeMoneyApiError(`Orange Money a refusé ${operation} (${response.status}) : ${message}`);
  }
  return payload;
}

function getApiHeaders(accessToken, config) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (config.subscriptionKey) headers['Ocp-Apim-Subscription-Key'] = config.subscriptionKey;
  return headers;
}

async function getAccessToken(config) {
  if (cachedAccessToken && cachedAccessTokenExpiresAt > Date.now() + 30_000) {
    return cachedAccessToken;
  }

  const authorization = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64');
  const response = await fetch(config.tokenUrl, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${authorization}`,
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await readJsonResponse(response, 'l’authentification');
  if (typeof payload.access_token !== 'string' || !payload.access_token) {
    throw new OrangeMoneyApiError('Orange Money n’a pas fourni de jeton d’accès.');
  }
  const expiresIn = Number(payload.expires_in);
  cachedAccessToken = payload.access_token;
  cachedAccessTokenExpiresAt = Date.now() + (Number.isFinite(expiresIn) ? expiresIn : 300) * 1000;
  return cachedAccessToken;
}

async function initiatePayment({ orderId, amount, reference, returnUrl, cancelUrl, notificationUrl }) {
  const config = getConfig();
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new OrangeMoneyApiError('Le montant à payer est invalide.', 400);
  }
  const accessToken = await getAccessToken(config);
  const response = await fetch(
    `${config.apiBaseUrl}/orange-money-webpay/${config.environment}/v1/webpayment`,
    {
      method: 'POST',
      headers: getApiHeaders(accessToken, config),
      body: JSON.stringify({
        merchant_key: config.merchantKey,
        currency: config.currency,
        order_id: orderId,
        amount,
        reference: reference || orderId,
        lang: 'fr',
        return_url: returnUrl,
        cancel_url: cancelUrl,
        notif_url: notificationUrl,
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const payload = await readJsonResponse(response, 'la création du paiement');
  if (
    typeof payload.pay_token !== 'string'
    || !payload.pay_token
    || typeof payload.notif_token !== 'string'
    || !payload.notif_token
    || typeof payload.payment_url !== 'string'
  ) {
    throw new OrangeMoneyApiError('La réponse Orange Money ne contient pas les informations de paiement attendues.');
  }
  let paymentUrl;
  try {
    paymentUrl = new URL(payload.payment_url);
  } catch {
    throw new OrangeMoneyApiError('Orange Money a retourné une URL de paiement invalide.');
  }
  if (paymentUrl.protocol !== 'https:') {
    throw new OrangeMoneyApiError('Orange Money a retourné une URL de paiement non sécurisée.');
  }
  return {
    payToken: payload.pay_token,
    notificationToken: payload.notif_token,
    paymentUrl: paymentUrl.toString(),
  };
}

async function getTransactionStatus({ orderId, amount, payToken }) {
  const config = getConfig();
  const accessToken = await getAccessToken(config);
  const response = await fetch(
    `${config.apiBaseUrl}/orange-money-webpay/${config.environment}/v1/transactionstatus`,
    {
      method: 'POST',
      headers: getApiHeaders(accessToken, config),
      body: JSON.stringify({
        merchant_key: config.merchantKey,
        order_id: orderId,
        amount,
        pay_token: payToken,
      }),
      signal: AbortSignal.timeout(15_000),
    },
  );
  const payload = await readJsonResponse(response, 'la vérification du paiement');
  const status = String(payload.status || '').toUpperCase();
  if (payload.order_id && String(payload.order_id) !== orderId) {
    throw new OrangeMoneyApiError('La vérification Orange Money a retourné une commande différente.');
  }
  if (payload.amount != null && Number(payload.amount) !== amount) {
    throw new OrangeMoneyApiError('Le montant confirmé par Orange Money ne correspond pas au montant attendu.');
  }
  if (payload.currency && String(payload.currency).toUpperCase() !== config.currency.toUpperCase()) {
    throw new OrangeMoneyApiError('La devise confirmée par Orange Money ne correspond pas à la devise attendue.');
  }
  return {
    status: ORANGE_STATUSES.has(status) ? status : 'UNKNOWN',
    transactionId: typeof payload.txnid === 'string' || typeof payload.txnid === 'number'
      ? String(payload.txnid)
      : null,
  };
}

function resetAccessTokenCache() {
  cachedAccessToken = null;
  cachedAccessTokenExpiresAt = 0;
}

module.exports = {
  OrangeMoneyApiError,
  getConfig,
  getTransactionStatus,
  initiatePayment,
  resetAccessTokenCache,
};
