const crypto = require('node:crypto');
const { query, withTransaction } = require('../Services/db.service');
const orangeMoney = require('../Services/orange-money.service');
const { ensureDocumentRequestsSchema } = require('./documents.controller');

async function ensureOrangePaymentSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS orange_money_transactions (
      id BIGINT NOT NULL AUTO_INCREMENT,
      order_id VARCHAR(40) NOT NULL,
      target_type ENUM('contract','document') NOT NULL,
      target_id INT NOT NULL,
      id_utilisateur INT NOT NULL,
      id_paiement INT NULL,
      amount INT NOT NULL,
      currency CHAR(3) NOT NULL,
      status ENUM('pending','success','failed','expired') NOT NULL DEFAULT 'pending',
      pay_token VARCHAR(255) NULL,
      notification_token_hash CHAR(64) NULL,
      payment_url TEXT NULL,
      operator_transaction_id VARCHAR(100) NULL,
      provider_status VARCHAR(30) NULL,
      last_status_check_at DATETIME NULL,
      notification_received_at DATETIME NULL,
      date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      date_modification DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY uq_orange_money_order_id (order_id),
      KEY idx_orange_money_target (target_type, target_id, id_utilisateur, status),
      KEY idx_orange_money_user (id_utilisateur, date_creation)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
}

function getCurrentUserId(req) {
  const id = Number(req.user?.id ?? req.user?.id_utilisateur ?? req.user?.userId ?? req.user?.sub);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function createOrderId() {
  return `CK-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
}

function getReturnUrls(orderId) {
  const appBaseUrl = process.env.APP_BASE_URL;
  const apiBaseUrl = process.env.PUBLIC_API_BASE_URL;
  if (!appBaseUrl || !apiBaseUrl) {
    const error = new Error('APP_BASE_URL et PUBLIC_API_BASE_URL doivent être configurées pour activer Orange Money.');
    error.status = 503;
    throw error;
  }
  let appUrl;
  let apiUrl;
  try {
    appUrl = new URL(appBaseUrl);
    apiUrl = new URL(apiBaseUrl);
  } catch {
    const error = new Error('APP_BASE_URL et PUBLIC_API_BASE_URL doivent être des URL valides.');
    error.status = 503;
    throw error;
  }
  if (
    (process.env.NODE_ENV === 'production' && (appUrl.protocol !== 'https:' || apiUrl.protocol !== 'https:'))
    || appUrl.username || appUrl.password || apiUrl.username || apiUrl.password
    || (apiUrl.pathname !== '/' && apiUrl.pathname !== '')
  ) {
    const error = new Error('Les URL Orange Money doivent être publiques, sans identifiants ni chemin API; HTTPS est obligatoire en production.');
    error.status = 503;
    throw error;
  }
  return {
    returnUrl: `${appBaseUrl.replace(/\/+$/, '')}/paiement/retour-orange?order_id=${encodeURIComponent(orderId)}`,
    cancelUrl: `${appBaseUrl.replace(/\/+$/, '')}/paiement/retour-orange?order_id=${encodeURIComponent(orderId)}`,
    notificationUrl: `${apiBaseUrl.replace(/\/+$/, '')}/api/payments/orange-money/notification`,
  };
}

function hashNotificationToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function notificationTokenMatches(token, expectedHash) {
  if (typeof token !== 'string' || !expectedHash) return false;
  const actualHash = Buffer.from(hashNotificationToken(token), 'hex');
  const savedHash = Buffer.from(expectedHash, 'hex');
  return actualHash.length === savedHash.length && crypto.timingSafeEqual(actualHash, savedHash);
}

async function getContractPaymentProgress(execute, contractId) {
  const [parties, listingRows, paidRows] = await Promise.all([
    execute(
      "SELECT DISTINCT id_utilisateur FROM parties_contrats WHERE id_contrat = ? AND id_utilisateur IS NOT NULL AND role LIKE '%coloc%'",
      [contractId],
    ),
    execute(
      `SELECT a.total_colocataires FROM contrats c
         JOIN annonces a ON a.id_annonce = c.id_annonce
        WHERE c.id_contrat = ? LIMIT 1`,
      [contractId],
    ),
    execute(
      `SELECT DISTINCT id_utilisateur FROM paiements
        WHERE id_contrat = ? AND service_type = 'contrat' AND statut IN ('conforme','valide')`,
      [contractId],
    ),
  ]);
  const colocIds = parties.map((party) => Number(party.id_utilisateur));
  const paidIds = new Set(paidRows.map((payment) => Number(payment.id_utilisateur)));
  const total = Math.max(1, colocIds.length || Number(listingRows[0]?.total_colocataires) || 1);
  const paidCount = colocIds.length
    ? colocIds.filter((id) => paidIds.has(id)).length
    : paidIds.size;
  return {
    paidCount,
    total,
    allPaid: colocIds.length
      ? colocIds.every((id) => paidIds.has(id))
      : paidCount >= total,
  };
}

async function createPaymentIntent({ targetType, targetId, userId, amount, createLinkedPayment, onIntentCreated }) {
  const orderId = createOrderId();
  const urls = getReturnUrls(orderId);
  const config = orangeMoney.getConfig();
  const intent = await withTransaction(async (tx) => {
    const lockQuery = targetType === 'contract'
      ? 'SELECT id_contrat FROM contrats WHERE id_contrat = ? FOR UPDATE'
      : 'SELECT id_demande FROM demandes_documents_contractuels WHERE id_demande = ? AND id_utilisateur = ? AND client_deleted = 0 FOR UPDATE';
    const lockedTarget = targetType === 'contract'
      ? await tx(lockQuery, [targetId])
      : await tx(lockQuery, [targetId, userId]);
    if (!lockedTarget.length) {
      const error = new Error('La demande de paiement est introuvable.');
      error.status = 404;
      throw error;
    }

    const pending = await tx(
      `SELECT order_id, amount, currency, status, payment_url
         FROM orange_money_transactions
        WHERE target_type = ? AND target_id = ? AND id_utilisateur = ? AND status = 'pending'
        ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [targetType, targetId, userId],
    );
    if (pending.length) return { existing: true, ...pending[0] };

    if (targetType === 'contract') {
      const activePayments = await tx(
        `SELECT id_paiement FROM paiements
          WHERE id_contrat = ? AND id_utilisateur = ? AND service_type = 'contrat'
            AND statut IN ('a-verifier','conforme','valide','en_attente')
          LIMIT 1 FOR UPDATE`,
        [targetId, userId],
      );
      if (activePayments.length) {
        const error = new Error('Un paiement est déjà soumis ou confirmé pour ce contrat.');
        error.status = 409;
        throw error;
      }
    }

    let paymentId = null;
    if (createLinkedPayment) paymentId = await createLinkedPayment(tx, orderId);
    await tx(
      `INSERT INTO orange_money_transactions
        (order_id, target_type, target_id, id_utilisateur, id_paiement, amount, currency, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [orderId, targetType, targetId, userId, paymentId, amount, config.currency],
    );
    if (onIntentCreated) await onIntentCreated(tx, orderId);
    return { existing: false, order_id: orderId, amount, currency: config.currency, id_paiement: paymentId };
  });

  if (intent.existing) {
    if (intent.payment_url) {
      return {
        order_id: intent.order_id,
        amount: Number(intent.amount),
        currency: intent.currency,
        status: 'pending',
        payment_url: intent.payment_url,
      };
    }
    const error = new Error('Un paiement Orange Money est déjà en cours. Réessaie dans quelques instants.');
    error.status = 409;
    throw error;
  }

  try {
    const providerPayment = await orangeMoney.initiatePayment({
      orderId,
      amount,
      reference: orderId,
      ...urls,
    });
    await query(
      `UPDATE orange_money_transactions
          SET pay_token = ?, notification_token_hash = ?, payment_url = ?
        WHERE order_id = ? AND status = 'pending'`,
      [providerPayment.payToken, hashNotificationToken(providerPayment.notificationToken), providerPayment.paymentUrl, orderId],
    );
    return {
      order_id: orderId,
      amount,
      currency: intent.currency,
      status: 'pending',
      payment_url: providerPayment.paymentUrl,
    };
  } catch (error) {
    await query(
      `UPDATE orange_money_transactions SET status = 'failed', provider_status = 'INITIATION_FAILED'
        WHERE order_id = ? AND status = 'pending'`,
      [orderId],
    );
    if (intent.id_paiement) {
      await query("UPDATE paiements SET statut = 'echoue' WHERE id_paiement = ?", [intent.id_paiement]);
    }
    if (targetType === 'document') {
      await query(
        `UPDATE demandes_documents_contractuels
            SET statut_paiement = 'en-attente'
          WHERE id_demande = ? AND id_utilisateur = ? AND statut = 'brouillon' AND statut_paiement = 'paiement-en-cours'`,
        [targetId, userId],
      );
    }
    throw error;
  }
}

async function setProviderFailure(row, providerStatus) {
  const nextStatus = providerStatus === 'EXPIRED' ? 'expired' : 'failed';
  await withTransaction(async (tx) => {
    const locked = await tx('SELECT id, id_paiement, status FROM orange_money_transactions WHERE id = ? FOR UPDATE', [row.id]);
    if (!locked.length || locked[0].status !== 'pending') return;
    await tx(
      'UPDATE orange_money_transactions SET status = ?, provider_status = ? WHERE id = ?',
      [nextStatus, providerStatus, row.id],
    );
    if (locked[0].id_paiement) {
      await tx("UPDATE paiements SET statut = 'echoue' WHERE id_paiement = ?", [locked[0].id_paiement]);
    } else if (row.target_type === 'document') {
      await tx(
        `UPDATE demandes_documents_contractuels
            SET statut_paiement = 'en-attente'
          WHERE id_demande = ? AND id_utilisateur = ? AND statut = 'brouillon' AND statut_paiement = 'paiement-en-cours'`,
        [row.target_id, row.id_utilisateur],
      );
    }
  });
}

async function setPaymentSuccess(row, providerStatus, transactionId) {
  return withTransaction(async (tx) => {
    const lockedRows = await tx('SELECT * FROM orange_money_transactions WHERE id = ? FOR UPDATE', [row.id]);
    const locked = lockedRows[0];
    if (!locked) return { status: 'failed' };
    if (locked.status === 'success') return { status: 'success', target_type: locked.target_type };
    if (locked.status !== 'pending') return { status: locked.status, target_type: locked.target_type };

    if (locked.target_type === 'contract') {
      await tx(
        `UPDATE paiements SET statut = 'conforme', montant_recu = ?, reference_operateur = ?
          WHERE id_paiement = ? AND id_utilisateur = ?`,
        [locked.amount, locked.order_id, locked.id_paiement, locked.id_utilisateur],
      );
      const progress = await getContractPaymentProgress(tx, locked.target_id);
      const { paidCount, total, allPaid } = progress;
      if (allPaid) {
        await tx(
          "UPDATE contrats SET statut = 'emis', date_emission = COALESCE(date_emission, NOW()) WHERE id_contrat = ?",
          [locked.target_id],
        );
      }
      await tx(
        `UPDATE orange_money_transactions
            SET status = 'success', provider_status = ?, operator_transaction_id = ?, notification_received_at = COALESCE(notification_received_at, NOW())
          WHERE id = ?`,
        [providerStatus, transactionId, locked.id],
      );
      return { status: 'success', target_type: 'contract', paidCount, total, allPaid };
    }

    const updated = await tx(
      `UPDATE demandes_documents_contractuels
          SET statut = 'a-verifier', statut_paiement = 'conforme',
              moyen_paiement = 'Orange Money', reference_operateur = ?
        WHERE id_demande = ? AND id_utilisateur = ? AND client_deleted = 0 AND statut = 'brouillon'`,
      [transactionId || locked.order_id, locked.target_id, locked.id_utilisateur],
    );
    if (!updated.affectedRows) {
      const error = new Error('Le paiement est confirmé, mais la demande de document n’est plus disponible. Contacte l’équipe Coloc’KOO.');
      error.status = 409;
      throw error;
    }
    await tx(
      `UPDATE orange_money_transactions
          SET status = 'success', provider_status = ?, operator_transaction_id = ?, notification_received_at = COALESCE(notification_received_at, NOW())
        WHERE id = ?`,
      [providerStatus, transactionId, locked.id],
    );
    return { status: 'success', target_type: 'document' };
  });
}

async function verifyPayment(row, { statusCheckClaimed = false } = {}) {
  if (row.status !== 'pending' || !row.pay_token) return row.status;
  if (!statusCheckClaimed) {
    await query('UPDATE orange_money_transactions SET last_status_check_at = NOW() WHERE id = ?', [row.id]);
  }
  const result = await orangeMoney.getTransactionStatus({
    orderId: row.order_id,
    amount: Number(row.amount),
    payToken: row.pay_token,
  });
  if (result.status === 'SUCCESS') {
    return setPaymentSuccess(row, result.status, result.transactionId);
  }
  if (result.status === 'FAILED' || result.status === 'EXPIRED') {
    await setProviderFailure(row, result.status);
    return { status: result.status === 'EXPIRED' ? 'expired' : 'failed', target_type: row.target_type };
  }
  if (result.status !== 'UNKNOWN') {
    await query('UPDATE orange_money_transactions SET provider_status = ? WHERE id = ?', [result.status, row.id]);
  }
  return { status: 'pending', target_type: row.target_type };
}

async function initiateContractPayment(req, res, next) {
  try {
    await ensureOrangePaymentSchema();
    const userId = getCurrentUserId(req);
    if (!userId) return res.status(401).json({ message: 'Session utilisateur invalide.' });
    const contractId = Number(req.params.id);
    if (!Number.isSafeInteger(contractId) || contractId <= 0) {
      return res.status(400).json({ message: 'Contrat invalide.' });
    }
    const contracts = await query(
      `SELECT c.id_contrat, c.montant_total, c.statut, a.id_annonce, a.id_utilisateur AS owner_id, a.total_colocataires
         FROM contrats c JOIN annonces a ON a.id_annonce = c.id_annonce
        WHERE c.id_contrat = ? LIMIT 1`,
      [contractId],
    );
    if (!contracts.length) return res.status(404).json({ message: 'Contrat introuvable.' });
    const contract = contracts[0];
    const parties = await query(
      'SELECT id_utilisateur, role FROM parties_contrats WHERE id_contrat = ? AND id_utilisateur IS NOT NULL',
      [contractId],
    );
    const colocIds = parties.filter((party) => /coloc/i.test(party.role || '')).map((party) => Number(party.id_utilisateur));
    const role = String(req.user?.role || req.user?.poste || '').toLowerCase();
    const isStaff = ['super_admin', 'superadmin', 'admin', 'moderator', 'moderateur'].includes(role);
    if (!colocIds.includes(userId) && userId !== Number(contract.owner_id) && !isStaff) {
      return res.status(403).json({ message: 'Seuls les colocataires du contrat peuvent régler leur part.' });
    }
    const payerCount = Math.max(1, colocIds.length || Number(contract.total_colocataires) || 1);
    const amount = Math.ceil(Number(contract.montant_total || 0) / payerCount);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return res.status(409).json({ message: 'Le montant de ce contrat ne permet pas de lancer un paiement.' });
    }
    const result = await createPaymentIntent({
      targetType: 'contract',
      targetId: contractId,
      userId,
      amount,
      createLinkedPayment: async (tx, orderId) => {
        const reference = `OM-${crypto.randomBytes(7).toString('hex').toUpperCase()}`;
        const inserted = await tx(
          `INSERT INTO paiements
            (reference, id_utilisateur, id_contrat, id_annonce, montant_du, montant_recu, moyen_paiement, service_type, statut, date_paiement, reference_operateur)
           VALUES (?, ?, ?, ?, ?, 0, 'Orange Money', 'contrat', 'en_attente', CURDATE(), ?)`,
          [reference, userId, contractId, contract.id_annonce, amount, orderId],
        );
        return inserted.insertId;
      },
    });
    res.status(201).json({ ...result, reference: result.order_id, montant: amount });
  } catch (error) {
    next(error);
  }
}

async function initiateDocumentPayment(req, res, next) {
  try {
    await ensureDocumentRequestsSchema();
    await ensureOrangePaymentSchema();
    const userId = getCurrentUserId(req);
    if (!userId) return res.status(401).json({ message: 'Session utilisateur invalide.' });
    const documentId = Number(req.params.id);
    if (!Number.isSafeInteger(documentId) || documentId <= 0) {
      return res.status(400).json({ message: 'Demande de document invalide.' });
    }
    const requests = await query(
      `SELECT id_demande, reference, montant, statut, statut_paiement, template_id, profil_demandeur,
              autorisation_filename, mandat_filename
         FROM demandes_documents_contractuels
        WHERE id_demande = ? AND id_utilisateur = ? AND client_deleted = 0 LIMIT 1`,
      [documentId, userId],
    );
    if (!requests.length) return res.status(404).json({ message: 'Demande introuvable.' });
    const request = requests[0];
    if (request.statut !== 'brouillon') {
      return res.status(409).json({ message: 'Le paiement de cette demande a déjà été soumis.' });
    }
    if (!['en-attente', 'paiement-en-cours'].includes(request.statut_paiement)) {
      return res.status(409).json({ message: 'Le statut de paiement de cette demande ne permet pas de lancer un nouveau règlement.' });
    }
    if (request.template_id === 'contrat_intercolocs' && request.profil_demandeur === 'locataire' && !request.autorisation_filename) {
      return res.status(400).json({ message: 'Ajoutez l’Autorisation de colocation signée avant le paiement.' });
    }
    if (request.template_id === 'contrat_mandacolocs' && request.profil_demandeur === 'professionnel' && !request.mandat_filename) {
      return res.status(400).json({ message: 'Ajoutez le Mandat de gestion signé avant le paiement.' });
    }
    const amount = Number(request.montant);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      return res.status(409).json({ message: 'Le montant de cette demande ne permet pas de lancer un paiement.' });
    }
    const result = await createPaymentIntent({
      targetType: 'document',
      targetId: documentId,
      userId,
      amount,
      onIntentCreated: async (tx, orderId) => {
        const updated = await tx(
          `UPDATE demandes_documents_contractuels
              SET statut_paiement = 'paiement-en-cours', moyen_paiement = 'Orange Money', reference_operateur = ?
            WHERE id_demande = ? AND id_utilisateur = ? AND statut = 'brouillon' AND statut_paiement = 'en-attente'`,
          [orderId, documentId, userId],
        );
        if (!updated.affectedRows) {
          const error = new Error('Une autre tentative de paiement est déjà en cours pour cette demande.');
          error.status = 409;
          throw error;
        }
      },
    });
    res.status(201).json({ ...result, reference: result.order_id, montant: amount });
  } catch (error) {
    next(error);
  }
}

async function receiveNotification(req, res, next) {
  try {
    await ensureOrangePaymentSchema();
    const orderId = String(req.body?.order_id || '').trim();
    const notificationToken = req.body?.notif_token;
    if (!orderId || typeof notificationToken !== 'string') {
      return res.status(400).json({ message: 'Notification Orange Money invalide.' });
    }
    const rows = await query(
      'SELECT * FROM orange_money_transactions WHERE order_id = ? LIMIT 1',
      [orderId],
    );
    if (!rows.length || !notificationTokenMatches(notificationToken, rows[0].notification_token_hash)) {
      return res.status(401).json({ message: 'Notification Orange Money non authentifiée.' });
    }
    await query(
      'UPDATE orange_money_transactions SET notification_received_at = NOW() WHERE id = ?',
      [rows[0].id],
    );
    const status = await verifyPayment(rows[0]);
    res.json({ received: true, status: typeof status === 'string' ? status : status.status });
  } catch (error) {
    next(error);
  }
}

async function getPaymentStatus(req, res, next) {
  try {
    await ensureOrangePaymentSchema();
    const userId = getCurrentUserId(req);
    if (!userId) return res.status(401).json({ message: 'Session utilisateur invalide.' });
    const orderId = String(req.params.orderId || '');
    const rows = await query(
      'SELECT * FROM orange_money_transactions WHERE order_id = ? AND id_utilisateur = ? LIMIT 1',
      [orderId, userId],
    );
    if (!rows.length) return res.status(404).json({ message: 'Transaction introuvable.' });
    let transaction = rows[0];
    if (transaction.status === 'pending' && transaction.pay_token) {
      const claim = await query(
        `UPDATE orange_money_transactions SET last_status_check_at = NOW()
          WHERE id = ? AND status = 'pending'
            AND (last_status_check_at IS NULL OR last_status_check_at <= DATE_SUB(NOW(), INTERVAL 5 SECOND))`,
        [transaction.id],
      );
      if (claim.affectedRows) {
        const checked = await verifyPayment(transaction, { statusCheckClaimed: true });
      if (typeof checked === 'object' && checked.status) {
        transaction = { ...transaction, status: checked.status };
      } else {
        transaction.status = checked;
      }
      if (checked && typeof checked === 'object') transaction.target_type = checked.target_type || transaction.target_type;
      }
    }
    const response = {
      order_id: transaction.order_id,
      status: transaction.status,
      target_type: transaction.target_type,
      amount: Number(transaction.amount),
      currency: transaction.currency,
    };
    if (transaction.target_type === 'contract') {
      Object.assign(response, await getContractPaymentProgress(query, transaction.target_id));
    }
    res.json(response);
  } catch (error) {
    next(error);
  }
}

module.exports = {
  getPaymentStatus,
  initiateContractPayment,
  initiateDocumentPayment,
  receiveNotification,
};
