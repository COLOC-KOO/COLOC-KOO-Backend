const bcrypt = require('bcryptjs');
const { query, insertAndGetId, withTransaction } = require('../Services/db.service');
const { mapAnnonceRow, mapUserRow } = require('../Services/mappers');
const { ensureBoosterSchema, normalizeBoosterPayload } = require('../Services/booster.service');
const { insertInApp } = require('../Services/notify.service');
const { normalizeRole } = require('../Middleware/auth.middleware');
const journalService = require('../Services/journal.service');
const {
  setMaintenanceMode: persistMaintenanceMode,
  MAINTENANCE_CONFIG_KEY,
} = require('../Services/siteMaintenance.service');

let partnerPricingSchemaPromise;
const PARTNER_PRICING_CONFIG_KEY = 'PARTNER_PRICING';
const DEFAULT_PARTNER_PRICING = Object.freeze({
  Bronze: 0,
  Argent: 0,
  Or: 0,
  Diamant: 0,
});

async function ensurePartnerPricingSchema() {
  if (!partnerPricingSchemaPromise) {
    partnerPricingSchemaPromise = (async () => {
      const columns = await query(
        'SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1',
        ['partenaires', 'montant']
      );
      if (!columns.length) {
        await query('ALTER TABLE partenaires ADD COLUMN montant DECIMAL(14,2) NOT NULL DEFAULT 0 AFTER niveau');
      }
    })().catch((error) => {
      partnerPricingSchemaPromise = undefined;
      throw error;
    });
  }
  await partnerPricingSchemaPromise;
}

async function getPartnerPricing() {
  await ensureBackofficeSchema();
  const rows = await query(
    'SELECT valeur FROM configuration_backoffice WHERE cle = ? LIMIT 1',
    [PARTNER_PRICING_CONFIG_KEY]
  );
  if (!rows.length || rows[0].valeur == null) return { ...DEFAULT_PARTNER_PRICING };

  let stored = rows[0].valeur;
  if (typeof stored === 'string') {
    try {
      stored = JSON.parse(stored);
    } catch (error) {
      throw new Error('La grille tarifaire des partenaires est invalide.');
    }
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    throw new Error('La grille tarifaire des partenaires est invalide.');
  }

  const pricing = {};
  for (const level of Object.keys(DEFAULT_PARTNER_PRICING)) {
    if (stored[level] === null || stored[level] === undefined || stored[level] === '') {
      throw new Error(`Le tarif partenaire ${level} est invalide.`);
    }
    const amount = Number(stored[level]);
    if (!Number.isFinite(amount) || amount < 0) {
      throw new Error(`Le tarif partenaire ${level} est invalide.`);
    }
    pricing[level] = amount;
  }
  return pricing;
}

async function partnerPricing(req, res, next) {
  try {
    res.json(await getPartnerPricing());
  } catch (err) {
    next(err);
  }
}

async function updatePartnerPricing(req, res, next) {
  try {
    const pricing = req.body?.tarifs;
    if (!pricing || typeof pricing !== 'object' || Array.isArray(pricing)) {
      return res.status(400).json({ message: 'La grille tarifaire est requise.' });
    }
    const normalized = {};
    for (const level of Object.keys(DEFAULT_PARTNER_PRICING)) {
      if (pricing[level] === null || pricing[level] === undefined || pricing[level] === '') {
        return res.status(400).json({ message: `Le tarif ${level} est requis.` });
      }
      const amount = Number(pricing[level]);
      if (!Number.isFinite(amount) || amount < 0) {
        return res.status(400).json({ message: `Le tarif ${level} doit être un nombre positif ou nul.` });
      }
      normalized[level] = amount;
    }

    await ensureBackofficeSchema();
    await ensurePartnerPricingSchema();
    await withTransaction(async (tx) => {
      await tx(
        'INSERT INTO configuration_backoffice (cle, valeur) VALUES (?, ?) ON DUPLICATE KEY UPDATE valeur = VALUES(valeur), date_modification = NOW()',
        [PARTNER_PRICING_CONFIG_KEY, JSON.stringify(normalized)]
      );
      await tx(
        `UPDATE partenaires
         SET montant = CASE niveau
           WHEN 'Bronze' THEN ?
           WHEN 'Argent' THEN ?
           WHEN 'Or' THEN ?
           WHEN 'Diamant' THEN ?
           ELSE montant
         END`,
        [normalized.Bronze, normalized.Argent, normalized.Or, normalized.Diamant]
      );
    });
    await logAction(req, 'Correction', 'configuration', null, { cle: PARTNER_PRICING_CONFIG_KEY });
    res.json({ message: 'Grille tarifaire des partenaires enregistrée.' });
  } catch (err) {
    next(err);
  }
}

const WARNING_REASONS = [
  'Renseignements manquants',
  'Prix a justifier',
  'Photos non representatives',
  'Offre non conforme (pas une coloc)',
  'Suspicion d arnaque',
  'Contenu inapproprie',
  'Comportement/ harcelement',
  'Notification de Suspension',
];

function actorId(req) {
  return req.user?.id || req.user?.id_utilisateur || null;
}

async function ensureBackofficeSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS journal_actions (
      id_action INT NOT NULL AUTO_INCREMENT,
      id_utilisateur INT NULL,
      action VARCHAR(80) NOT NULL,
      cible_type VARCHAR(80) NULL,
      cible_id INT NULL,
      details JSON NULL,
      date_action DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id_action),
      KEY idx_journal_action_date (date_action),
      KEY idx_journal_action_type (action)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS objectifs_equipe (
      id_objectif INT NOT NULL AUTO_INCREMENT,
      libelle VARCHAR(255) NOT NULL,
      objectif INT NOT NULL DEFAULT 0,
      realise INT NOT NULL DEFAULT 0,
      periode ENUM('jour','semaine','mois','trimestre','annee') NOT NULL DEFAULT 'mois',
      statut ENUM('actif','termine','archive') NOT NULL DEFAULT 'actif',
      date_creation DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id_objectif)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await query(`
    CREATE TABLE IF NOT EXISTS configuration_backoffice (
      cle VARCHAR(120) NOT NULL,
      valeur JSON NULL,
      date_modification DATETIME NULL ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (cle)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);

  await query("ALTER TABLE contrats MODIFY COLUMN statut ENUM('a-emettre','a-planifier','brouillon','emis','envoye','signe','annule') NOT NULL DEFAULT 'a-emettre'").catch(() => {});
  await query("ALTER TABLE candidatures MODIFY COLUMN statut ENUM('envoyee','recu','dossier','signature','convention','en_attente','acceptee','refusee','constituee') NOT NULL DEFAULT 'envoyee'").catch(() => {});
}

let memberVerificationSchemaPromise;
async function ensureMemberVerificationSchema() {
  if (!memberVerificationSchemaPromise) {
    memberVerificationSchemaPromise = (async () => {
      const statusColumn = await query(
        'SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1',
        ['utilisateurs', 'statut_verification']
      );
      if (!statusColumn.length) {
        await query("ALTER TABLE utilisateurs ADD COLUMN statut_verification VARCHAR(30) NOT NULL DEFAULT 'a_verifier'");
        await query("UPDATE utilisateurs SET statut_verification = CASE WHEN est_verifie = 1 THEN 'conforme' ELSE 'a_verifier' END");
      }
      const reasonColumn = await query(
        'SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1',
        ['utilisateurs', 'motif_verification']
      );
      if (!reasonColumn.length) {
        await query('ALTER TABLE utilisateurs ADD COLUMN motif_verification TEXT NULL');
      }
      await query(
        "UPDATE utilisateurs SET statut_verification = 'conforme' WHERE est_verifie = 1 AND statut_verification = 'a_verifier'"
      );
    })();
  }
  try {
    await memberVerificationSchemaPromise;
  } catch (err) {
    memberVerificationSchemaPromise = undefined;
    throw err;
  }
}

let memberModerationSchemaPromise;
async function ensureMemberModerationSchema() {
  if (!memberModerationSchemaPromise) {
    memberModerationSchemaPromise = (async () => {
      const columns = [
        ['date_suspension', 'DATETIME NULL'],
        ['id_suspension_par', 'INT NULL'],
        ['motif_suspension', 'TEXT NULL'],
      ];
      for (const [name, definition] of columns) {
        const rows = await query(
          'SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1',
          ['utilisateurs', name]
        );
        if (!rows.length) {
          await query(`ALTER TABLE utilisateurs ADD COLUMN ${name} ${definition}`);
        }
      }
    })().catch((error) => {
      memberModerationSchemaPromise = undefined;
      throw error;
    });
  }
  await memberModerationSchemaPromise;
}

async function logAction(req, action, cibleType, cibleId, details = null) {
  await ensureBackofficeSchema();
  await journalService.logAction(actorId(req), action, cibleType, cibleId, details);
}

function validDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function shiftDate(value, days) {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

async function dashboard(req, res, next) {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const startDate = req.query.startDate || `${today.slice(0, 7)}-01`;
    const endDate = req.query.endDate || today;
    if (!validDateOnly(startDate) || !validDateOnly(endDate) || startDate > endDate) {
      return res.status(400).json({ message: 'Période invalide.' });
    }
    const dayCount = Math.round((Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86400000) + 1;
    const previousEnd = shiftDate(startDate, -1);
    const previousStart = shiftDate(previousEnd, -(dayCount - 1));
    const ranges = [
      { start: startDate, end: endDate },
      { start: previousStart, end: previousEnd },
    ];
    const [listings, applications, members, revenues, queue, reports] = await Promise.all([
      Promise.all(ranges.map(({ start, end }) => query(
        `SELECT COUNT(*) AS n FROM annonces
         WHERE statut = 'active' AND DATE(COALESCE(date_publication, date_creation)) BETWEEN ? AND ?`,
        [start, end]
      ))),
      Promise.all(ranges.map(({ start, end }) => query(
        'SELECT COUNT(*) AS n FROM candidatures WHERE DATE(date_creation) BETWEEN ? AND ?',
        [start, end]
      ))),
      Promise.all(ranges.map(({ start, end }) => query(
        "SELECT COUNT(*) AS n FROM utilisateurs WHERE statut = 'active' AND DATE(date_inscription) BETWEEN ? AND ?",
        [start, end]
      ))),
      Promise.all(ranges.map(({ start, end }) => query(
        `SELECT COALESCE(SUM(montant_recu), 0) AS n FROM paiements
         WHERE DATE(date_paiement) BETWEEN ? AND ? AND statut IN ('conforme','valide')`,
        [start, end]
      ))),
      query("SELECT COUNT(*) AS n FROM annonces WHERE statut = 'pending'"),
      query("SELECT COUNT(*) AS n FROM signalements WHERE statut IN ('new','in_progress')"),
    ]);

    const amount = (rows) => Number(rows[0]?.n || 0);

    res.json({
      startDate,
      endDate,
      previousStartDate: previousStart,
      previousEndDate: previousEnd,
      annoncesFile: amount(queue),
      signalements: amount(reports),
      annoncesMois: amount(listings[0]),
      candidaturesMois: amount(applications[0]),
      membresActifs: amount(members[0]),
      chiffreAffairesMois: amount(revenues[0]),
      comparaison: {
        annonces: amount(listings[0]) - amount(listings[1]),
        candidatures: amount(applications[0]) - amount(applications[1]),
        membres: amount(members[0]) - amount(members[1]),
        revenus: amount(revenues[0]) - amount(revenues[1]),
        annoncesPrecedentes: amount(listings[1]),
        candidaturesPrecedentes: amount(applications[1]),
        membresPrecedents: amount(members[1]),
        revenusPrecedents: amount(revenues[1]),
      },
    });
  } catch (err) {
    next(err);
  }
}

async function queue(req, res, next) {
  try {
    const rows = await query(
      `
      SELECT a.*, u.nom AS auteur_nom, u.prenom AS auteur_prenom,
             v.nom_ville, r.nom_region, ch.prix_loyer,
             GROUP_CONCAT(DISTINCT ea.amenity ORDER BY ea.id SEPARATOR '||') AS amenities,
             GROUP_CONCAT(DISTINCT ra.regle ORDER BY ra.id SEPARATOR '||') AS rules,
             GROUP_CONCAT(DISTINCT pa.url ORDER BY pa.ordre, pa.id_photo SEPARATOR '||') AS photos
      FROM annonces a
      JOIN utilisateurs u ON u.id_utilisateur = a.id_utilisateur
      JOIN villes v ON v.id_ville = a.id_ville
      JOIN regions r ON r.id_region = v.id_region
      LEFT JOIN chambres ch ON ch.id_annonce = a.id_annonce
      LEFT JOIN equipements_annonces ea ON ea.id_annonce = a.id_annonce
      LEFT JOIN regles_annonces ra ON ra.id_annonce = a.id_annonce
      LEFT JOIN photos_annonces pa ON pa.id_annonce = a.id_annonce
      WHERE a.statut = 'pending'
      GROUP BY a.id_annonce
      ORDER BY a.date_creation DESC
      LIMIT 200
      `
    );
    res.json(rows.map(mapAnnonceRow));
  } catch (err) {
    next(err);
  }
}

const PUBLIC_TO_INTERNAL_ROLE = {
  moderateur: 'moderator',
  admin: 'admin',
  super_admin: 'super_admin',
  proprietaire: 'proprio',
  colocataire: 'coloc',
  agent: 'agent',
  agence: 'agent',
};

function normalizeMemberStatut(statut) {
  if (!statut) return 'active';
  if (statut === 'actif') return 'active';
  if (statut === 'suspendu') return 'suspended';
  if (statut === 'inactif') return 'inactive';
  return statut;
}

async function resolveRoleId(role) {
  const internalRole = PUBLIC_TO_INTERNAL_ROLE[role] || role || 'coloc';
  const rows = await query('SELECT id_role FROM roles WHERE nom_role = ? LIMIT 1', [internalRole]);
  return rows[0]?.id_role || 1;
}

function splitFullName(fullName) {
  const parts = String(fullName || '').trim().split(' ').filter(Boolean);
  if (parts.length === 0) return { prenom: '', nom: '' };
  if (parts.length === 1) return { prenom: parts[0], nom: '' };
  return { prenom: parts[0], nom: parts.slice(1).join(' ') };
}

async function members(req, res, next) {
  try {
    await ensureMemberVerificationSchema();
    await ensureMemberModerationSchema();
    const { role, q, statut, verification } = req.query;
    const roleMap = {
      locataires: 'coloc',
      colocataires: 'coloc',
      proprietaires: 'proprio',
      agences: 'agent',
      admins: ['admin', 'super_admin', 'moderator'],
    };
    const clauses = [];
    const values = [];
    if (role && role !== 'all' && role !== 'tous') {
      const mapped = roleMap[String(role).toLowerCase()] || role;
      if (Array.isArray(mapped)) {
        clauses.push(`r.nom_role IN (${mapped.map(() => '?').join(',')})`);
        values.push(...mapped);
      } else {
        clauses.push('r.nom_role = ?');
        values.push(mapped);
      }
    }
    if (statut && statut !== 'all') {
      clauses.push('u.statut = ?');
      values.push(statut);
    }
    if (verification && verification !== 'all') {
      clauses.push('u.statut_verification = ?');
      values.push(verification);
    }
    if (q) {
      clauses.push('(u.nom LIKE ? OR u.prenom LIKE ? OR u.email LIKE ? OR u.telephone LIKE ?)');
      values.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
    }

    const rows = await query(
      `SELECT u.*, r.nom_role,
              suspension_actor.nom AS suspension_actor_nom,
              suspension_actor.prenom AS suspension_actor_prenom,
              COUNT(DISTINCT a.id_annonce) AS annonces_count,
              COUNT(DISTINCT c.id_candidature) AS candidatures_count,
              COUNT(DISTINCT s.id_signalement) AS signalements_count
       FROM utilisateurs u
       JOIN roles r ON r.id_role = u.id_role
       LEFT JOIN utilisateurs suspension_actor ON suspension_actor.id_utilisateur = u.id_suspension_par
       LEFT JOIN annonces a ON a.id_utilisateur = u.id_utilisateur
       LEFT JOIN candidatures c ON c.id_utilisateur = u.id_utilisateur
       LEFT JOIN signalements s ON s.id_utilisateur_cible = u.id_utilisateur
       ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
       GROUP BY u.id_utilisateur
       ORDER BY u.date_inscription DESC
       LIMIT 500`,
      values
    );
    res.json(rows.map(row => ({
      ...mapUserRow(row),
      verificationStatus: row.statut_verification,
      verificationReason: row.motif_verification,
      suspensionDate: row.date_suspension,
      suspensionReason: row.motif_suspension,
      suspensionActor: [row.suspension_actor_prenom, row.suspension_actor_nom].filter(Boolean).join(' ') || null,
      annoncesCount: Number(row.annonces_count || 0),
      candidaturesCount: Number(row.candidatures_count || 0),
      signalementsCount: Number(row.signalements_count || 0),
    })));
  } catch (err) {
    next(err);
  }
}

async function memberDetails(req, res, next) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(400).json({ message: 'Identifiant utilisateur invalide.' });
    await ensureMemberVerificationSchema();
    await ensureMemberModerationSchema();
    await ensureBackofficeSchema();

    const [memberRows, annonces, candidatures, equipes, historique, signalements] = await Promise.all([
      query(
        `SELECT u.*, r.nom_role,
                suspension_actor.nom AS suspension_actor_nom,
                suspension_actor.prenom AS suspension_actor_prenom
         FROM utilisateurs u
         JOIN roles r ON r.id_role = u.id_role
         LEFT JOIN utilisateurs suspension_actor ON suspension_actor.id_utilisateur = u.id_suspension_par
         WHERE u.id_utilisateur = ?
         LIMIT 1`,
        [id]
      ),
      query(
        `SELECT a.id_annonce, a.titre, a.statut, a.date_creation, a.date_publication, v.nom_ville
         FROM annonces a
         LEFT JOIN villes v ON v.id_ville = a.id_ville
         WHERE a.id_utilisateur = ?
         ORDER BY a.date_creation DESC LIMIT 100`,
        [id]
      ),
      query(
        `SELECT c.id_candidature, c.id_annonce, c.statut, c.date_creation, a.titre
         FROM candidatures c
         LEFT JOIN annonces a ON a.id_annonce = c.id_annonce
         WHERE c.id_utilisateur = ?
         ORDER BY c.date_creation DESC LIMIT 100`,
        [id]
      ),
      query(
        `SELECT e.id_equipe, e.nom, e.statut, e.date_creation, e.id_annonce, a.titre AS annonce_titre
         FROM membres_equipes me
         JOIN equipes e ON e.id_equipe = me.id_equipe
         LEFT JOIN annonces a ON a.id_annonce = e.id_annonce
         WHERE me.id_utilisateur = ?
         ORDER BY e.date_creation DESC LIMIT 100`,
        [id]
      ),
      query(
        `SELECT ja.id_action, ja.action, ja.cible_type, ja.cible_id, ja.details, ja.date_action,
                actor.nom AS acteur_nom, actor.prenom AS acteur_prenom
         FROM journal_actions ja
         LEFT JOIN utilisateurs actor ON actor.id_utilisateur = ja.id_utilisateur
         WHERE ja.id_utilisateur = ?
            OR (ja.cible_type IN ('utilisateur', 'profil') AND ja.cible_id = ?)
         ORDER BY ja.date_action DESC LIMIT 100`,
        [id, id]
      ),
      query(
        `SELECT s.id_signalement, s.statut, s.raison, s.description, s.date_signalement,
                s.id_utilisateur_signalant, s.id_utilisateur_cible, s.id_annonce,
                reporter.nom AS signaleur_nom, reporter.prenom AS signaleur_prenom,
                a.titre AS annonce_titre
         FROM signalements s
         LEFT JOIN utilisateurs reporter ON reporter.id_utilisateur = s.id_utilisateur_signalant
         LEFT JOIN annonces a ON a.id_annonce = s.id_annonce
         WHERE s.id_utilisateur_cible = ? OR s.id_utilisateur_signalant = ?
         ORDER BY s.date_signalement DESC LIMIT 100`,
        [id, id]
      ),
    ]);

    if (!memberRows.length) return res.status(404).json({ message: 'Utilisateur introuvable.' });
    const row = memberRows[0];
    res.json({
      member: {
        ...mapUserRow(row),
        verificationStatus: row.statut_verification,
        verificationReason: row.motif_verification,
        suspensionDate: row.date_suspension,
        suspensionReason: row.motif_suspension,
        suspensionActor: [row.suspension_actor_prenom, row.suspension_actor_nom].filter(Boolean).join(' ') || null,
      },
      annonces,
      candidatures,
      equipes,
      historique,
      signalements,
    });
  } catch (err) {
    next(err);
  }
}

async function createMember(req, res, next) {
  try {
    const { nom, email, telephone, mot_de_passe, role, statut } = req.body;
    if (!nom || !email) {
      return res.status(400).json({ message: 'Nom et email sont requis.' });
    }

    const existing = await query('SELECT id_utilisateur FROM utilisateurs WHERE email = ? LIMIT 1', [email]);
    if (existing.length > 0) {
      return res.status(400).json({ message: 'Email dÃ©jÃ  utilisÃ©.' });
    }

    const roleId = await resolveRoleId(role);
    const { prenom, nom: nomValue } = splitFullName(nom);
    const password = mot_de_passe && String(mot_de_passe).trim().length > 0 ? mot_de_passe : '123456';
    const hash = await bcrypt.hash(password, 10);
    const userId = await insertAndGetId(
      'INSERT INTO utilisateurs (email, telephone, mot_de_passe, nom, prenom, statut, id_role) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [email, telephone || null, hash, nomValue || nom, prenom, normalizeMemberStatut(statut), roleId]
    );

    const rows = await query(
      `SELECT u.*, r.nom_role
       FROM utilisateurs u
       JOIN roles r ON r.id_role = u.id_role
       WHERE u.id_utilisateur = ?
       LIMIT 1`,
      [userId]
    );
    const user = rows[0] ? mapUserRow(rows[0]) : null;
    res.status(201).json(user ? { ...user, mot_de_passe: password } : null);
  } catch (err) {
    next(err);
  }
}

async function updateMember(req, res, next) {
  try {
    const allowed = ['nom', 'email', 'telephone', 'statut', 'role'];
    const sets = [];
    const values = [];
    const body = req.body;

    if (body.nom) {
      const { prenom, nom: nomValue } = splitFullName(body.nom);
      sets.push('nom = ?', 'prenom = ?');
      values.push(nomValue || body.nom, prenom);
    }
    if (body.email !== undefined) {
      sets.push('email = ?');
      values.push(body.email);
    }
    if (body.telephone !== undefined) {
      sets.push('telephone = ?');
      values.push(body.telephone || null);
    }
    if (body.statut !== undefined) {
      sets.push('statut = ?');
      values.push(normalizeMemberStatut(body.statut));
    }
    if (body.role !== undefined) {
      const roleId = await resolveRoleId(body.role);
      sets.push('id_role = ?');
      values.push(roleId);
    }
    if (body.mot_de_passe !== undefined && body.mot_de_passe !== '') {
      const passHash = await bcrypt.hash(body.mot_de_passe, 10);
      sets.push('mot_de_passe = ?');
      values.push(passHash);
    }

    if (sets.length === 0) {
      return res.status(400).json({ message: 'Aucune modification fournie.' });
    }

    values.push(req.params.id);
    await query(`UPDATE utilisateurs SET ${sets.join(', ')} WHERE id_utilisateur = ?`, values);

    const rows = await query(
      `SELECT u.*, r.nom_role
       FROM utilisateurs u
       JOIN roles r ON r.id_role = u.id_role
       WHERE u.id_utilisateur = ?
       LIMIT 1`,
      [req.params.id]
    );
    if (!rows.length) {
      return res.status(404).json({ message: 'Membre introuvable.' });
    }
    res.json(mapUserRow(rows[0]));
  } catch (err) {
    next(err);
  }
}

async function deleteMember(req, res, next) {
  try {
    await query('DELETE FROM utilisateurs WHERE id_utilisateur = ?', [req.params.id]);
    await logAction(req, 'Suppression', 'utilisateur', req.params.id, null);
    res.json({ message: 'Membre supprimÃ©.' });
  } catch (err) {
    next(err);
  }
}

async function stats(req, res, next) {
  try {
    const rows = await query(
      `
      SELECT DATE_FORMAT(date_creation, '%Y-%m') AS month,
             COUNT(*) AS annonces
      FROM annonces
      GROUP BY DATE_FORMAT(date_creation, '%Y-%m')
      ORDER BY month DESC
      LIMIT 12
      `
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
}

async function moderateAnnonce(req, res, next) {
  try {
    const { statut } = req.body;
    const allowedStatuses = ['pending', 'active', 'rejected', 'archived', 'expired', 'en_attente', 'refusee', 'terminee'];
    if (!allowedStatuses.includes(statut)) {
      return res.status(400).json({ message: 'Statut invalide.' });
    }
    const publicationSql = statut === 'active' ? ', date_publication = COALESCE(date_publication, NOW())' : '';
    const action = statut === 'active' ? 'Validation' : statut === 'rejected' ? 'Rejet' : 'Correction';
    await journalService.ensureJournalSchema();
    const moderation = await withTransaction(async (tx) => {
      const [current] = await tx('SELECT statut FROM annonces WHERE id_annonce = ? FOR UPDATE', [req.params.id]);
      if (!current) return { missing: true, changed: false };
      if (current.statut === statut) return { missing: false, changed: false };
      await tx(
        `UPDATE annonces SET statut = ?, date_modification = NOW()${publicationSql} WHERE id_annonce = ?`,
        [statut, req.params.id]
      );
      await journalService.insertJournalAction(tx, actorId(req), action, 'annonce', req.params.id, {
        ancien_statut: current.statut,
        statut,
      });
      return { missing: false, changed: true };
    });
    if (moderation.missing) return res.status(404).json({ message: 'Annonce introuvable.' });
    res.json({
      message: moderation.changed ? 'Annonce mise a jour.' : 'Le statut de l’annonce est déjà à jour.',
      changed: moderation.changed,
    });
  } catch (err) {
    next(err);
  }
}

async function moderateMemberVerification(req, res, next) {
  try {
    await ensureMemberVerificationSchema();
    const statut = String(req.body.statut || '');
    const raison = String(req.body.raison || '').trim();
    if (!['a_verifier', 'conforme', 'non_conforme'].includes(statut)) {
      return res.status(400).json({ message: 'Statut de vérification invalide.' });
    }
    if (statut === 'non_conforme' && !raison) {
      return res.status(400).json({ message: 'Un motif est requis pour refuser le profil.' });
    }
    const action = statut === 'conforme' ? 'Validation' : statut === 'non_conforme' ? 'Rejet' : 'Correction';
    await journalService.ensureJournalSchema();
    const result = await withTransaction(async (tx) => {
      const [member] = await tx(
        'SELECT id_utilisateur, statut_verification, motif_verification FROM utilisateurs WHERE id_utilisateur = ? FOR UPDATE',
        [req.params.id]
      );
      if (!member) return { missing: true, changed: false };
      if (member.statut_verification === statut && (statut !== 'non_conforme' || raison === String(member.motif_verification || '').trim())) {
        return { missing: false, changed: false };
      }
      await tx(
        `UPDATE utilisateurs
         SET statut_verification = ?, est_verifie = ?, motif_verification = ?
         WHERE id_utilisateur = ?`,
        [statut, statut === 'conforme' ? 1 : 0, statut === 'non_conforme' ? raison : null, req.params.id]
      );
      await journalService.insertJournalAction(
        tx,
        actorId(req),
        action,
        'profil',
        req.params.id,
        { ancien_statut: member.statut_verification, statut, raison: statut === 'non_conforme' ? raison : null }
      );
      return { missing: false, changed: true };
    });
    if (result.missing) return res.status(404).json({ message: 'Utilisateur introuvable.' });
    res.json({
      message: result.changed ? 'Vérification du profil mise à jour.' : 'Le statut de vérification est déjà à jour.',
      changed: result.changed,
      statut,
      raison: statut === 'non_conforme' ? raison : null,
    });
  } catch (err) {
    next(err);
  }
}

// Statuts acceptes par la colonne utilisateurs.statut
const MEMBER_STATUSES = ['active', 'inactive', 'suspended', 'banned'];

async function moderateMember(req, res, next) {
  try {
    const { raison, date_suspension_fin } = req.body;
    const statut = normalizeMemberStatut(req.body.statut);
    const reason = String(raison || '').trim();

    if (!MEMBER_STATUSES.includes(statut)) {
      return res.status(400).json({ message: `Statut invalide. Valeurs possibles : ${MEMBER_STATUSES.join(', ')}.` });
    }
    if (statut === 'suspended' && !reason) {
      return res.status(400).json({ message: 'Un motif est obligatoire pour suspendre un compte.' });
    }
    await ensureMemberModerationSchema();

    // Un membre du staff ne peut pas se suspendre lui-meme (il perdrait l'acces).
    if (Number(req.params.id) === Number(req.user?.id) && statut !== 'active') {
      return res.status(400).json({ message: 'Vous ne pouvez pas modifier le statut de votre propre compte.' });
    }

    const result = await withTransaction(async (tx) => {
      const [cible] = await tx(
        `SELECT u.id_utilisateur, u.statut, u.motif_suspension, r.nom_role
         FROM utilisateurs u JOIN roles r ON r.id_role = u.id_role
         WHERE u.id_utilisateur = ? FOR UPDATE`,
        [req.params.id]
      );
      if (!cible) return { missing: true, forbidden: false, changed: false };
      if (cible.nom_role === 'super_admin' && normalizeRole(req.user?.role || req.user?.poste) !== 'super_admin') {
        return { missing: false, forbidden: true, changed: false };
      }
      const changed = cible.statut !== statut ||
        (statut === 'suspended' && String(cible.motif_suspension || '').trim() !== reason);
      if (!changed) return { missing: false, forbidden: false, changed: false };

      await tx(
        `UPDATE utilisateurs
         SET statut = ?, date_suspension_fin = ?,
             date_suspension = ?, id_suspension_par = ?, motif_suspension = ?
         WHERE id_utilisateur = ?`,
        [
          statut,
          statut === 'suspended' ? date_suspension_fin || null : null,
          statut === 'suspended' ? new Date() : null,
          statut === 'suspended' ? actorId(req) : null,
          statut === 'suspended' ? reason : null,
          req.params.id,
        ]
      );
      await journalService.insertJournalAction(
        tx,
        actorId(req),
        statut === 'suspended' ? 'Suspension' : cible.statut === 'suspended' ? 'Réactivation' : 'Correction',
        'utilisateur',
        req.params.id,
        { statut, raison: statut === 'suspended' ? reason : null }
      );
      return { missing: false, forbidden: false, changed: true };
    });
    if (result.missing) return res.status(404).json({ message: 'Utilisateur introuvable.' });
    if (result.forbidden) return res.status(403).json({ message: 'Seul un super administrateur peut modifier ce compte.' });
    res.json({ message: result.changed ? 'Membre mis a jour.' : 'Le statut du membre est déjà à jour.', statut, changed: result.changed });
  } catch (err) {
    next(err);
  }
}

async function signalements(req, res, next) {
  try {
    const rows = await query(
      `SELECT s.*,
              COALESCE(s.statut, 'new') AS statut,
              us.nom AS signaleur_nom, us.prenom AS signaleur_prenom, us.email AS signaleur_email,
              uc.nom AS cible_nom, uc.prenom AS cible_prenom, uc.email AS cible_email,
              a.titre AS annonce_titre, m.contenu AS message_contenu
       FROM signalements s
       LEFT JOIN utilisateurs us ON us.id_utilisateur = s.id_utilisateur_signalant
       LEFT JOIN utilisateurs uc ON uc.id_utilisateur = s.id_utilisateur_cible
       LEFT JOIN annonces a ON a.id_annonce = s.id_annonce
       LEFT JOIN messages m ON m.id_message = s.id_message
       ORDER BY s.date_signalement DESC
       LIMIT 500`
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
}

async function signalementConversation(req, res, next) {
  try {
    const reportRows = await query(
      `SELECT s.*, us.nom AS signaleur_nom, us.prenom AS signaleur_prenom,
              uc.nom AS cible_nom, uc.prenom AS cible_prenom
       FROM signalements s
       LEFT JOIN utilisateurs us ON us.id_utilisateur = s.id_utilisateur_signalant
       LEFT JOIN utilisateurs uc ON uc.id_utilisateur = s.id_utilisateur_cible
       WHERE s.id_signalement = ? LIMIT 1`,
      [req.params.id]
    );
    if (reportRows.length === 0) return res.status(404).json({ message: 'Signalement introuvable.' });
    const report = reportRows[0];
    let a = report.id_utilisateur_signalant;
    let b = report.id_utilisateur_cible;
    if ((!a || !b) && report.id_message) {
      const msg = await query('SELECT id_expediteur, id_destinataire FROM messages WHERE id_message = ? LIMIT 1', [report.id_message]);
      a = a || msg[0]?.id_expediteur;
      b = b || msg[0]?.id_destinataire;
    }
    const messages = a && b ? await query(
      `SELECT m.*, ex.nom AS expediteur_nom, ex.prenom AS expediteur_prenom,
              de.nom AS destinataire_nom, de.prenom AS destinataire_prenom,
              an.titre AS annonce_titre
       FROM messages m
       JOIN utilisateurs ex ON ex.id_utilisateur = m.id_expediteur
       JOIN utilisateurs de ON de.id_utilisateur = m.id_destinataire
       LEFT JOIN annonces an ON an.id_annonce = m.id_annonce
       WHERE ((m.id_expediteur = ? AND m.id_destinataire = ?) OR (m.id_expediteur = ? AND m.id_destinataire = ?))
         AND (? IS NULL OR m.id_annonce = ? OR m.id_annonce IS NULL)
       ORDER BY m.date_envoi ASC`,
      [a, b, b, a, report.id_annonce, report.id_annonce]
    ) : [];
    res.json({
      signalement: {
        ...report,
        signaleur_nom: report.signaleur_nom,
        signaleur_prenom: report.signaleur_prenom,
        cible_nom: report.cible_nom,
        cible_prenom: report.cible_prenom,
      },
      membreA: a,
      membreB: b,
      messages,
    });
  } catch (err) {
    next(err);
  }
}

async function updateSignalement(req, res, next) {
  try {
    const { statut, action, raison } = req.body;
    const normalizedStatus = ['new', 'in_progress', 'resolved', 'dismissed'].includes(statut)
      ? statut
      : action === 'dismiss'
        ? 'dismissed'
        : action === 'warn'
          ? 'in_progress'
          : action === 'resolve'
            ? 'resolved'
            : 'resolved';
    const actionName = action === 'dismiss' ? 'Classement sans suite' : action === 'warn' ? 'Avertissement' : action === 'resolve' ? 'Resolution' : 'Correction';
    await journalService.ensureJournalSchema();
    const result = await withTransaction(async (tx) => {
      const [current] = await tx('SELECT statut FROM signalements WHERE id_signalement = ? FOR UPDATE', [req.params.id]);
      if (!current) return { missing: true, changed: false };
      if (current.statut === normalizedStatus) return { missing: false, changed: false };
      await tx(
        'UPDATE signalements SET statut = ?, date_resolution = IF(? IN ("resolved","dismissed"), NOW(), date_resolution) WHERE id_signalement = ?',
        [normalizedStatus, normalizedStatus, req.params.id]
      );
      await journalService.insertJournalAction(tx, actorId(req), actionName, 'signalement', req.params.id, {
        ancien_statut: current.statut,
        statut: normalizedStatus,
        raison,
      });
      return { missing: false, changed: true };
    });
    if (result.missing) return res.status(404).json({ message: 'Signalement introuvable.' });
    res.json({
      message: result.changed ? 'Signalement mis a jour.' : 'Le signalement est déjà dans ce statut.',
      changed: result.changed,
    });
  } catch (err) {
    next(err);
  }
}

async function warningReasons(req, res) {
  res.json(WARNING_REASONS);
}

async function sendWarning(req, res, next) {
  try {
    const { id_utilisateur, raison, contenu } = req.body;
    if (!id_utilisateur) return res.status(400).json({ message: 'Utilisateur requis.' });
    const subject = raison || 'Avertissement ColocKOO';
    const text = contenu || `Avertissement: ${subject}`;
    const id = await insertAndGetId(
      `INSERT INTO messages (id_expediteur, id_destinataire, sujet, contenu, est_lu)
       VALUES (?, ?, ?, ?, 0)`,
      [actorId(req), id_utilisateur, subject, text]
    );
    await insertInApp(id_utilisateur, 'message', subject, text, '/compte?tab=conversations');
    await logAction(req, 'Message', 'utilisateur', id_utilisateur, { raison: subject, id_message: id });
    res.status(201).json({ id_message: id, redirect: '/admin/messages' });
  } catch (err) {
    next(err);
  }
}

async function conversations(req, res, next) {
  try {
    const rows = await query(
      `SELECT last.membre_a, last.membre_b,
              last.interlocuteur_id,
              u.nom AS interlocuteur_nom, u.prenom AS interlocuteur_prenom,
              last.contenu AS apercu_message,
              last.date_envoi AS dernier_message, last.date_envoi AS date_dernier_message,
              totals.total_messages, totals.non_lus
       FROM (
         SELECT m.*,
                LEAST(m.id_expediteur, m.id_destinataire) AS membre_a,
                GREATEST(m.id_expediteur, m.id_destinataire) AS membre_b,
                CASE WHEN m.id_expediteur = ? THEN m.id_destinataire ELSE m.id_expediteur END AS interlocuteur_id
         FROM messages m
         INNER JOIN (
           SELECT LEAST(id_expediteur, id_destinataire) AS membre_a,
                  GREATEST(id_expediteur, id_destinataire) AS membre_b,
                  MAX(id_message) AS dernier_id
           FROM messages GROUP BY membre_a, membre_b
         ) latest ON latest.dernier_id = m.id_message
       ) last
       JOIN utilisateurs u ON u.id_utilisateur = last.interlocuteur_id
       JOIN (
         SELECT LEAST(id_expediteur, id_destinataire) AS membre_a,
                GREATEST(id_expediteur, id_destinataire) AS membre_b,
                COUNT(*) AS total_messages,
                SUM(CASE WHEN est_lu = 0 THEN 1 ELSE 0 END) AS non_lus
         FROM messages GROUP BY membre_a, membre_b
       ) totals ON totals.membre_a = last.membre_a AND totals.membre_b = last.membre_b
       ORDER BY last.date_envoi DESC
       LIMIT 300`,
      [actorId(req)]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
}

async function conversationMessages(req, res, next) {
  try {
    const a = Number(req.params.a);
    const b = Number(req.params.b);
    const admin = Number(actorId(req));
    const rows = await query(
      `SELECT m.*, ex.nom AS expediteur_nom, ex.prenom AS expediteur_prenom,
              de.nom AS destinataire_nom, de.prenom AS destinataire_prenom,
              a.titre AS annonce_titre
       FROM messages m
       JOIN utilisateurs ex ON ex.id_utilisateur = m.id_expediteur
       JOIN utilisateurs de ON de.id_utilisateur = m.id_destinataire
       LEFT JOIN annonces a ON a.id_annonce = m.id_annonce
       WHERE ((m.id_expediteur = ? AND m.id_destinataire = ?) OR (m.id_expediteur = ? AND m.id_destinataire = ?))
          OR (m.id_expediteur = ? AND m.id_destinataire IN (?, ?))
          OR (m.id_destinataire = ? AND m.id_expediteur IN (?, ?))
       ORDER BY m.date_envoi ASC`,
      [a, b, b, a, admin, a, b, admin, a, b]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
}

async function contactMessages(req, res, next) {
  try {
    const rows = await query('SELECT * FROM messages_contact ORDER BY date_creation DESC LIMIT 500');
    res.json(rows);
  } catch (err) {
    next(err);
  }
}

async function deleteContactMessage(req, res, next) {
  try {
    await query('DELETE FROM messages_contact WHERE id_message = ?', [req.params.id]);
    res.json({ message: 'Message de contact supprime.' });
  } catch (err) {
    next(err);
  }
}

async function replyContactMessage(req, res, next) {
  try {
    const { contenu, statut = 'read' } = req.body;
    await query('UPDATE messages_contact SET statut = ? WHERE id_message = ?', [statut, req.params.id]);
    await logAction(req, 'Message', 'message_contact', req.params.id, { contenu });
    res.json({ message: 'Reponse enregistree.', redirect: '/admin/messages' });
  } catch (err) {
    next(err);
  }
}

async function journal(req, res, next) {
  try {
    await ensureBackofficeSchema();
    const rows = await query(
      `SELECT ja.*, u.nom, u.prenom, u.email, r.nom_role,
              COALESCE(
                a.titre,
                NULLIF(TRIM(CONCAT_WS(' ', cible_user.prenom, cible_user.nom)), ''),
                p.nom,
                service.nom,
                CASE WHEN s.id_signalement IS NOT NULL THEN CONCAT('Signalement #', s.id_signalement) END,
                CASE WHEN ja.cible_type IS NOT NULL AND ja.cible_id IS NOT NULL
                  THEN CONCAT(ja.cible_type, ' #', ja.cible_id)
                  ELSE ja.cible_type
                END
              ) AS cible_libelle
       FROM journal_actions ja
       LEFT JOIN utilisateurs u ON u.id_utilisateur = ja.id_utilisateur
       LEFT JOIN roles r ON r.id_role = u.id_role
       LEFT JOIN annonces a ON ja.cible_type IN ('annonce', 'annonces') AND a.id_annonce = ja.cible_id
       LEFT JOIN utilisateurs cible_user ON ja.cible_type IN ('profil', 'utilisateur') AND cible_user.id_utilisateur = ja.cible_id
       LEFT JOIN partenaires p ON ja.cible_type = 'partenaire' AND p.id_partenaire = ja.cible_id
       LEFT JOIN services_ckoo service ON ja.cible_type = 'service_ckoo' AND service.id_service = ja.cible_id
       LEFT JOIN signalements s ON ja.cible_type = 'signalement' AND s.id_signalement = ja.cible_id
       ORDER BY ja.date_action DESC
       LIMIT 1000`
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
}

async function deleteJournalEntry(req, res, next) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ message: 'ID invalide.' });
    }

    await ensureBackofficeSchema();
    const deleted = await withTransaction(async (tx) => {
      const [existing] = await tx(
        'SELECT id_action, id_utilisateur, action, cible_type, cible_id, details FROM journal_actions WHERE id_action = ? FOR UPDATE',
        [id]
      );
      if (!existing) return false;
      await tx('DELETE FROM journal_actions WHERE id_action = ?', [id]);
      await journalService.insertJournalAction(tx, actorId(req), 'Suppression', 'journal_action', id, {
        action: existing.action,
        cible_type: existing.cible_type,
        cible_id: existing.cible_id,
      });
      return true;
    });
    if (!deleted) return res.status(404).json({ message: 'Entrée introuvable.' });
    res.json({ message: 'Entrée du journal supprimée et suppression tracée.' });
  } catch (err) {
    next(err);
  }
}

async function suiviMissions(req, res, next) {
  try {
    const [services, contratsCount, rdv, ca, demandes] = await Promise.all([
      query("SELECT COUNT(*) AS n FROM demandes_ckoo WHERE statut IN ('a-contacter','en-cours')"),
      query("SELECT COUNT(*) AS n FROM contrats WHERE MONTH(date_creation)=MONTH(CURDATE()) AND YEAR(date_creation)=YEAR(CURDATE())"),
      query("SELECT COUNT(*) AS n FROM demandes_ckoo WHERE date_rendez_vous >= NOW()"),
      query("SELECT COALESCE(SUM(montant_recu),0) AS n FROM paiements WHERE statut IN ('conforme','valide') AND MONTH(date_paiement)=MONTH(CURDATE()) AND YEAR(date_paiement)=YEAR(CURDATE())"),
      query(`SELECT d.*, a.titre, u.nom, u.prenom
             FROM demandes_ckoo d
             JOIN annonces a ON a.id_annonce = d.id_annonce
             JOIN utilisateurs u ON u.id_utilisateur = d.id_utilisateur
             ORDER BY d.date_creation DESC LIMIT 200`),
    ]);
    res.json({
      servicesEnCours: Number(services[0]?.n || 0),
      contratsEmisMois: Number(contratsCount[0]?.n || 0),
      rendezVousAvenir: Number(rdv[0]?.n || 0),
      chiffreAffairesMois: Number(ca[0]?.n || 0),
      demandes,
    });
  } catch (err) {
    next(err);
  }
}

async function servicesCkoo(req, res, next) {
  try {
    const rows = await query('SELECT * FROM services_ckoo ORDER BY est_actif DESC, nom ASC');
    res.json(
      rows.map((row) => ({
        ...row,
        villes_ids: parseVillesIds(row.villes_ids),
      }))
    );
  } catch (err) {
    next(err);
  }
}

// Villes_ids est stocke en JSON (colonne MySQL) mais le driver peut renvoyer
// une chaine, un tableau deja parse ou null. On normalise en tableau d'ints.
function parseVillesIds(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) return raw.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map(Number).filter((n) => Number.isInteger(n) && n > 0) : [];
    } catch {
      return [];
    }
  }
  return [];
}

// Verifie la portee d'un service et renvoie { visibilite, villes_ids (JSON string|null) }.
// Une portee 'zones' sans ville valide est refusee a l'enregistrement explicite,
// mais le defaut 'zones'/NULL reste autorise pour les lignes non encore configurees.
async function normalizeServiceVisibility({ visibilite, villes_ids }) {
  const mode = visibilite === 'toutes' ? 'toutes' : visibilite === 'zones' ? 'zones' : null;
  if (!mode) {
    const err = new Error("Visibilite invalide (attendu : 'toutes' ou 'zones').");
    err.status = 400;
    throw err;
  }
  if (mode === 'toutes') return { visibilite: 'toutes', villes_ids: null };

  const ids = parseVillesIds(villes_ids);
  if (ids.length) {
    const placeholders = ids.map(() => '?').join(',');
    const found = await query(`SELECT id_ville FROM villes WHERE id_ville IN (${placeholders})`, ids);
    if (found.length !== new Set(ids).size) {
      const err = new Error('Une ou plusieurs villes selectionnees sont introuvables.');
      err.status = 400;
      throw err;
    }
  }
  return { visibilite: 'zones', villes_ids: JSON.stringify(ids) };
}

async function createServiceCkoo(req, res, next) {
  try {
    const {
      cle_service,
      nom,
      description,
      prix,
      unite = 'heure',
      est_actif = 1,
      reduction_4_jours = 0,
      reduction_5_jours = 0,
      visibilite = 'zones',
      villes_ids,
    } = req.body;
    if (!nom) return res.status(400).json({ message: 'Nom requis.' });
    const reductions = [Number(reduction_4_jours), Number(reduction_5_jours)];
    if (reductions.some((reduction) => !Number.isFinite(reduction) || reduction < 0 || reduction > 100)) {
      return res.status(400).json({ message: 'Les réductions doivent être comprises entre 0 et 100 %.' });
    }
    if (reductions[1] < reductions[0]) {
      return res.status(400).json({ message: 'La réduction dès 5 jours doit être au moins égale à celle dès 4 jours.' });
    }
    const portee = await normalizeServiceVisibility({ visibilite, villes_ids });
    const id = await insertAndGetId(
      `INSERT INTO services_ckoo
         (cle_service, nom, description, prix, unite, est_actif, reduction_4_jours, reduction_5_jours, visibilite, villes_ids)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        cle_service || `service_${Date.now()}`,
        nom,
        description || null,
        prix || 0,
        unite,
        est_actif ? 1 : 0,
        reductions[0],
        reductions[1],
        portee.visibilite,
        portee.villes_ids,
      ]
    );
    await logAction(req, 'Correction', 'service_ckoo', id, { operation: 'creation' });
    res.status(201).json({ id_service: id });
  } catch (err) {
    next(err);
  }
}

async function updateServiceCkoo(req, res, next) {
  try {
    const allowed = [
      'cle_service',
      'nom',
      'description',
      'prix',
      'unite',
      'est_actif',
      'reduction_4_jours',
      'reduction_5_jours',
    ];
    for (const key of ['reduction_4_jours', 'reduction_5_jours']) {
      if (req.body[key] !== undefined) {
        const reduction = Number(req.body[key]);
        if (!Number.isFinite(reduction) || reduction < 0 || reduction > 100) {
          return res.status(400).json({ message: 'Les réductions doivent être comprises entre 0 et 100 %.' });
        }
        req.body[key] = reduction;
      }
    }
    if (req.body.reduction_4_jours !== undefined || req.body.reduction_5_jours !== undefined) {
      const [currentService] = await query(
        'SELECT reduction_4_jours, reduction_5_jours FROM services_ckoo WHERE id_service = ?',
        [req.params.id]
      );
      if (!currentService) return res.status(404).json({ message: 'Service introuvable.' });
      const reduction4Jours = Number(
        req.body.reduction_4_jours ?? currentService.reduction_4_jours
      );
      const reduction5Jours = Number(
        req.body.reduction_5_jours ?? currentService.reduction_5_jours
      );
      if (reduction5Jours < reduction4Jours) {
        return res.status(400).json({
          message: 'La réduction dès 5 jours doit être au moins égale à celle dès 4 jours.',
        });
      }
    }
    const sets = [];
    const values = [];
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        sets.push(`${key} = ?`);
        values.push(req.body[key]);
      }
    }
    if (req.body.visibilite !== undefined || req.body.villes_ids !== undefined) {
      const currentRows = await query(
        'SELECT visibilite, villes_ids FROM services_ckoo WHERE id_service = ?',
        [req.params.id]
      );
      if (!currentRows.length) return res.status(404).json({ message: 'Service introuvable.' });
      const portee = await normalizeServiceVisibility({
        visibilite: req.body.visibilite ?? currentRows[0].visibilite,
        villes_ids: req.body.villes_ids ?? currentRows[0].villes_ids,
      });
      sets.push('visibilite = ?');
      values.push(portee.visibilite);
      sets.push('villes_ids = ?');
      values.push(portee.villes_ids);
    }
    if (!sets.length) return res.status(400).json({ message: 'Aucune modification fournie.' });
    values.push(req.params.id);
    await query(`UPDATE services_ckoo SET ${sets.join(', ')} WHERE id_service = ?`, values);
    await logAction(req, 'Correction', 'service_ckoo', req.params.id, req.body);
    res.json({ message: 'Service mis a jour.' });
  } catch (err) {
    next(err);
  }
}

async function deleteServiceCkoo(req, res, next) {
  try {
    await query('UPDATE services_ckoo SET est_actif = 0 WHERE id_service = ?', [req.params.id]);
    await logAction(req, 'Correction', 'service_ckoo', req.params.id, { operation: 'desactivation' });
    res.json({ message: 'Service desactive.' });
  } catch (err) {
    next(err);
  }
}


async function boosters(req, res, next) {
  try {
    await ensureBoosterSchema();
    const rows = await query(`
      SELECT id_booster, nom, description, cle_service, duree, prix, unite, est_actif, date_creation
      FROM booster
      ORDER BY est_actif DESC, cle_service ASC, duree ASC, prix ASC, nom ASC
    `);
    res.json(rows);
  } catch (err) {
    next(err);
  }
}

async function createBooster(req, res, next) {
  try {
    await ensureBoosterSchema();
    const payload = normalizeBoosterPayload(req.body, 'boost_');
    if (!payload.nom) return res.status(400).json({ message: 'Nom requis.' });

    const id = await insertAndGetId(
      `INSERT INTO booster (cle_service, nom, description, duree, prix, unite, est_actif)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [payload.cle_service, payload.nom, payload.description, payload.duree, payload.prix, payload.unite, payload.est_actif]
    );
    await logAction(req, 'Correction', 'booster', id, { operation: 'creation', cle_service: payload.cle_service });
    res.status(201).json({ id_booster: id });
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'Cette cle_service existe deja.' });
    }
    next(err);
  }
}

async function updateBooster(req, res, next) {
  try {
    await ensureBoosterSchema();
    const allowed = ['cle_service', 'nom', 'description', 'duree', 'prix', 'unite', 'est_actif'];
    const sets = [];
    const values = [];

    for (const key of allowed) {
      if (req.body[key] === undefined) continue;
      let value = req.body[key];
      if (key === 'nom') value = String(value || '').trim();
      if (key === 'description') value = value ? String(value).trim() : null;
      if (key === 'cle_service') value = String(value || '').trim();
      if (key === 'duree') value = Math.max(1, Number.parseInt(value, 10) || 1);
      if (key === 'prix') value = Number.isFinite(Number(value)) ? Number(value) : 0;
      if (key === 'unite' && !['heure', 'jour', 'semaine', 'mois'].includes(value)) value = 'jour';
      if (key === 'est_actif') value = value === 0 || value === false ? 0 : 1;
      sets.push(`${key} = ?`);
      values.push(value);
    }

    if (!sets.length) return res.status(400).json({ message: 'Aucune modification fournie.' });
    values.push(req.params.id);
    await query(`UPDATE booster SET ${sets.join(', ')} WHERE id_booster = ?`, values);
    await logAction(req, 'Correction', 'booster', req.params.id, req.body);
    res.json({ message: 'Booster mis a jour.' });
  } catch (err) {
    if (err && err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'Cette cle_service existe deja.' });
    }
    next(err);
  }
}

async function deleteBooster(req, res, next) {
  try {
    await ensureBoosterSchema();
    await query('UPDATE booster SET est_actif = 0 WHERE id_booster = ?', [req.params.id]);
    await logAction(req, 'Correction', 'booster', req.params.id, { operation: 'desactivation' });
    res.json({ message: 'Booster desactive.' });
  } catch (err) {
    next(err);
  }
}
async function partenaireRequests(req, res, next) {
  try {
    const rows = await query(`
      SELECT id_demande, nom_entreprise, nom_contact, email, telephone, telephone_code, secteur, niveau_souhaite, message,
             statut, date_creation, souhaite_rappel, date_rappel, creneau_rappel, souhaite_plaquette
      FROM demandes_partenaires
      ORDER BY date_creation DESC
      LIMIT 100
    `);
    res.json(rows);
  } catch (err) {
    next(err);
  }
}

function parseMaybeJson(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === 'object') return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return String(value)
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
    }
  }
  return [];
}

async function statistiquesColocation(req, res, next) {
  try {
    console.log('ðŸ“Š GÃ©nÃ©ration des statistiques de colocation...');

    // RÃ©cupÃ©rer toutes les annonces avec leurs informations
    const rows = await query(`
      SELECT 
        a.id_annonce,
        a.type_propriete,
        a.total_colocataires,
        a.surface_totale,
        a.quartier,
        a.internet,
        a.parking_voitures,
        a.parking_motos,
        a.services_communs,
        a.date_creation,
        a.type_annonce,
        ch.surface as chambre_surface,
        ch.prix_loyer,
        ch.prix_charges,
        ch.montant_garantie,
        ch.est_meuble
      FROM annonces a
      LEFT JOIN chambres ch ON ch.id_annonce = a.id_annonce
      WHERE a.statut IN ('active', 'pending', 'en_attente')
      ORDER BY a.date_creation DESC
      LIMIT 1000
    `);

    console.log(`ðŸ“Š ${rows.length} annonces rÃ©cupÃ©rÃ©es`);

    // Transformer les donnÃ©es pour le frontend
    const items = rows.map(row => {
      let services = [];
      try {
        if (row.services_communs) {
          services = typeof row.services_communs === 'string' 
            ? JSON.parse(row.services_communs) 
            : row.services_communs;
        }
      } catch (e) {
        services = [];
      }

      // âœ… CORRECTION : Formater la date correctement
      let dateStr = '';
      if (row.date_creation) {
        if (typeof row.date_creation === 'string') {
          dateStr = row.date_creation.split('T')[0];
        } else if (row.date_creation instanceof Date) {
          dateStr = row.date_creation.toISOString().split('T')[0];
        } else {
          // Si c'est un objet MySQL, le convertir en chaÃ®ne
          dateStr = String(row.date_creation).split('T')[0];
        }
      }

      const typeMap = {
        'appartement': 'Appartement',
        'maison': 'Maison',
        'autre': 'Autre'
      };

      const annonceMap = {
        'existante': 'Colocation existante',
        'creation': 'CrÃ©ation'
      };

      const meubleMap = {
        'Oui': 'Oui',
        'Partiellement': 'Partiellement',
        'Non': 'Non',
        'Rachat': 'Rachat'
      };

      return {
        id: String(row.id_annonce || ''),
        date: dateStr,
        quartier: row.quartier || 'Non renseignÃ©',
        type: typeMap[row.type_propriete] || 'Autre',
        annonce: annonceMap[row.type_annonce] || 'Colocation existante',
        nbColocs: row.total_colocataires || 2,
        surface: row.surface_totale || 0,
        surfChambre: row.chambre_surface || 0,
        loyer: row.prix_loyer || 0,
        charges: row.prix_charges || 0,
        caution: row.montant_garantie || row.prix_loyer || 0,
        meuble: meubleMap[row.est_meuble] || 'Non',
        internet: row.internet || 'Aucune',
        parkingVoit: row.parking_voitures || 0,
        parking2r: row.parking_motos || 0,
        commod: services.length > 0 ? services : ['Eau courante', 'Ã‰lectricitÃ©'],
        svck: [],
        filles: false,
        garcons: false,
        animaux: false,
        fumeurs: false
      };
    });

    res.json({
      items,
      total: items.length,
      generatedAt: new Date().toISOString()
    });

  } catch (err) {
    console.error('âŒ Erreur statistiquesColocation:', err);
    next(err);
  }
}

async function updatePartenaireRequest(req, res, next) {
  try {
    const { statut } = req.body || {};
    const allowedStatuses = ['en_attente', 'acceptee', 'refusee'];
    if (statut !== undefined && !allowedStatuses.includes(statut)) {
      return res.status(400).json({ message: 'Statut invalide.' });
    }

    if (statut === undefined) {
      return res.status(400).json({ message: 'Aucune modification fournie.' });
    }

    await query('UPDATE demandes_partenaires SET statut = ? WHERE id_demande = ?', [statut, req.params.id]);
    await logAction(req, 'Correction', 'demande_partenaire', req.params.id, { operation: 'mise_a_jour', statut });
    res.json({ message: 'Demande de partenariat mise a jour.' });
  } catch (err) {
    next(err);
  }
}

async function deletePartenaireRequest(req, res, next) {
  try {
    await query('DELETE FROM demandes_partenaires WHERE id_demande = ?', [req.params.id]);
    await logAction(req, 'Correction', 'demande_partenaire', req.params.id, { operation: 'suppression' });
    res.json({ message: 'Demande de partenariat supprimee.' });
  } catch (err) {
    next(err);
  }
}

async function partenaires(req, res, next) {
  try {
    await ensurePartnerPricingSchema();
    const rows = await query(
      `SELECT p.*,
              (SELECT COUNT(*) FROM campagnes c
               WHERE c.id_partenaire = p.id_partenaire
                 AND COALESCE(c.statut, '') <> 'suspendue'
                 AND DATE(c.date_debut) <= CURRENT_DATE()
                 AND (c.date_fin IS NULL OR DATE(c.date_fin) >= CURRENT_DATE())) AS campagnes_en_cours
       FROM partenaires p
       ORDER BY p.actif DESC, p.niveau DESC, p.nom ASC`
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
}

async function uploadPartenaireLogo(req, res, next) {
  try {
    if (!req.file) return res.status(400).json({ message: 'Aucun fichier fourni.' });
    const baseUrl = process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
    res.status(201).json({
      url: `${baseUrl}/uploads/${req.file.filename}`,
      filename: req.file.filename,
    });
  } catch (err) {
    next(err);
  }
}

async function createPartenaire(req, res, next) {
  try {
    await ensurePartnerPricingSchema();
    const { nom, secteur, niveau = 'Bronze', remise, engagement, logo, actif = 1 } = req.body;
    if (typeof nom !== 'string' || !nom.trim()) return res.status(400).json({ message: 'Nom requis.' });
    if (!['Bronze', 'Argent', 'Or', 'Diamant'].includes(niveau)) {
      return res.status(400).json({ message: 'Niveau de partenariat invalide.' });
    }
    const pricing = await getPartnerPricing();
    const amount = pricing[niveau];
    const id = await insertAndGetId(
      'INSERT INTO partenaires (nom, secteur, niveau, montant, remise, engagement, logo, actif) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [nom.trim(), secteur || null, niveau, amount, remise || null, engagement || null, logo || null, actif ? 1 : 0]
    );
    await logAction(req, 'Creation', 'partenaire', id, { operation: 'creation' });
    res.status(201).json({ id_partenaire: id });
  } catch (err) {
    next(err);
  }
}

async function updatePartenaire(req, res, next) {
  try {
    await ensurePartnerPricingSchema();
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ message: 'Identifiant partenaire invalide.' });
    }
    const existing = await query('SELECT id_partenaire, niveau FROM partenaires WHERE id_partenaire = ?', [id]);
    if (!existing.length) return res.status(404).json({ message: 'Partenaire introuvable.' });

    const allowed = ['nom', 'secteur', 'niveau', 'remise', 'engagement', 'logo', 'actif'];
    const sets = [];
    const values = [];
    if (req.body.niveau !== undefined && !['Bronze', 'Argent', 'Or', 'Diamant'].includes(req.body.niveau)) {
      return res.status(400).json({ message: 'Niveau de partenariat invalide.' });
    }
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        values.push(req.body[key]);
        sets.push(`${key} = ?`);
      }
    }
    if (req.body.montant !== undefined && req.body.niveau === undefined) {
      return res.status(400).json({ message: 'Le montant est défini automatiquement selon le niveau du partenariat.' });
    }
    if (req.body.niveau !== undefined) {
      const pricing = await getPartnerPricing();
      sets.push('montant = ?');
      values.push(pricing[req.body.niveau]);
    }
    if (!sets.length) return res.status(400).json({ message: 'Aucune modification fournie.' });
    values.push(id);
    await query(`UPDATE partenaires SET ${sets.join(', ')} WHERE id_partenaire = ?`, values);
    await logAction(req, 'Correction', 'partenaire', id, req.body);
    res.json({ message: 'Partenaire mis a jour.' });
  } catch (err) {
    next(err);
  }
}

async function deletePartenaire(req, res, next) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ message: 'Identifiant partenaire invalide.' });
    }
    const existing = await query('SELECT id_partenaire FROM partenaires WHERE id_partenaire = ?', [id]);
    if (!existing.length) return res.status(404).json({ message: 'Partenaire introuvable.' });
    await query('DELETE FROM partenaires WHERE id_partenaire = ?', [id]);
    await logAction(req, 'Correction', 'partenaire', id, { operation: 'suppression' });
    res.json({ message: 'Partenaire supprime.' });
  } catch (err) {
    next(err);
  }
}

async function contrats(req, res, next) {
  try {
    await ensureBackofficeSchema();
    const rows = await query(
      `SELECT c.*, a.titre, a.quartier, v.nom_ville,
              COUNT(pc.id) AS parties_count
       FROM contrats c
       JOIN annonces a ON a.id_annonce = c.id_annonce
       JOIN villes v ON v.id_ville = a.id_ville
       LEFT JOIN parties_contrats pc ON pc.id_contrat = c.id_contrat
       GROUP BY c.id_contrat
       ORDER BY c.date_creation DESC
       LIMIT 500`
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
}

async function contratDetails(req, res, next) {
  try {
    const rows = await query('SELECT * FROM contrats WHERE id_contrat = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Contrat introuvable.' });
    const parties = await query(
      `SELECT pc.*, u.cin AS user_cin, u.telephone AS user_telephone, u.email AS user_email
       FROM parties_contrats pc
       LEFT JOIN utilisateurs u ON u.id_utilisateur = pc.id_utilisateur
       WHERE pc.id_contrat = ?
       ORDER BY pc.role, pc.id`,
      [req.params.id]
    );
    const hydratedParties = parties.map((party) => ({
      ...party,
      cin: party.cin || party.user_cin || null,
      telephone: party.telephone || party.user_telephone || null,
      email: party.email || party.user_email || null,
    }));
    res.json({ ...rows[0], parties: hydratedParties });
  } catch (err) {
    next(err);
  }
}

async function saveContrat(req, res, next) {
  try {
    await ensureBackofficeSchema();
    const { reference, id_annonce, type = 'contrat', statut = 'a-emettre', montant_total, parties = [] } = req.body;
    let id = req.params.id;
    if (!id_annonce) return res.status(400).json({ message: 'Annonce requise.' });
    if (id) {
      await query(
        'UPDATE contrats SET reference = ?, id_annonce = ?, type = ?, statut = ?, montant_total = ? WHERE id_contrat = ?',
        [reference, id_annonce, type, statut, montant_total || null, id]
      );
      await query('DELETE FROM parties_contrats WHERE id_contrat = ?', [id]);
    } else {
      id = await insertAndGetId(
        'INSERT INTO contrats (reference, id_annonce, type, statut, montant_total) VALUES (?, ?, ?, ?, ?)',
        [reference || `CT-${Date.now().toString().slice(-8)}`, id_annonce, type, statut, montant_total || null]
      );
    }
    for (const partie of parties) {
      const userRows = partie.id_utilisateur
        ? await query('SELECT cin, telephone, email FROM utilisateurs WHERE id_utilisateur = ? LIMIT 1', [partie.id_utilisateur])
        : [];
      const user = userRows[0] || {};
      await query(
        `INSERT INTO parties_contrats (id_contrat, id_utilisateur, nom_complet, role, cin, telephone, email, commentaire)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          partie.id_utilisateur || null,
          partie.nom_complet || null,
          partie.role || 'locataire',
          partie.cin || user.cin || null,
          partie.telephone || user.telephone || null,
          partie.email || user.email || null,
          partie.commentaire || null,
        ]
      );
    }
    await logAction(req, 'Correction', 'contrat', id, { statut });
    res.json({ id_contrat: Number(id), message: 'Contrat enregistre.' });
  } catch (err) {
    next(err);
  }
}

async function contratAction(req, res, next) {
  try {
    await ensureBackofficeSchema();
    const statusByAction = { signer: 'signe', envoyer: 'envoye', emettre: 'emis' };
    const statut = statusByAction[req.params.action];
    if (!statut) return res.status(400).json({ message: 'Action invalide.' });
    await query(
      'UPDATE contrats SET statut = ?, date_emission = IF(? IN ("emis","envoye"), COALESCE(date_emission, NOW()), date_emission) WHERE id_contrat = ?',
      [statut, statut, req.params.id]
    );
    if (req.params.action === 'envoyer') {
      const parties = await query('SELECT id_utilisateur FROM parties_contrats WHERE id_contrat = ? AND id_utilisateur IS NOT NULL', [req.params.id]);
      for (const partie of parties) {
        await insertInApp(
          partie.id_utilisateur,
          'systeme',
          'Contrat disponible',
          'Un contrat est disponible pour signature.',
          `/contrats/${req.params.id}`
        );
      }
    }
    await logAction(req, req.params.action === 'signer' ? 'Signature' : 'Message', 'contrat', req.params.id, { statut });
    res.json({ message: 'Contrat mis a jour.' });
  } catch (err) {
    next(err);
  }
}

async function partenairesStats(req, res, next) {
  try {
    const [regions, proprietaires, total] = await Promise.all([
      query(`SELECT r.nom_region, COUNT(a.id_annonce) AS total_annonces
             FROM regions r
             LEFT JOIN villes v ON v.id_region = r.id_region
             LEFT JOIN annonces a ON a.id_ville = v.id_ville
             GROUP BY r.id_region
             ORDER BY total_annonces DESC, r.nom_region ASC`),
      query(`SELECT u.id_utilisateur, u.nom, u.prenom, u.email, COUNT(a.id_annonce) AS total_annonces
             FROM utilisateurs u
             JOIN roles ro ON ro.id_role = u.id_role
             LEFT JOIN annonces a ON a.id_utilisateur = u.id_utilisateur
             WHERE ro.nom_role IN ('proprio','agent','admin','super_admin')
             GROUP BY u.id_utilisateur
             ORDER BY total_annonces DESC, u.nom ASC`),
      query('SELECT COUNT(*) AS total_annonces FROM annonces'),
    ]);
    res.json({ totalAnnonces: Number(total[0]?.total_annonces || 0), regions, proprietaires });
  } catch (err) {
    next(err);
  }
}

async function administration(req, res, next) {
  try {
    await ensureBackofficeSchema();
    const [versements, objectifs, configuration, performance, statsColoc] = await Promise.all([
      query(`SELECT p.*, u.nom, u.prenom, a.titre AS annonce_titre
             FROM paiements p
             JOIN utilisateurs u ON u.id_utilisateur = p.id_utilisateur
             LEFT JOIN annonces a ON a.id_annonce = p.id_annonce
             ORDER BY p.date_paiement DESC LIMIT 300`),
      query('SELECT * FROM objectifs_equipe ORDER BY date_creation DESC LIMIT 100'),
      query('SELECT * FROM configuration_backoffice ORDER BY cle ASC'),
      query(`SELECT
               (SELECT COUNT(*) FROM annonces WHERE statut='active') AS annonces_actives,
               (SELECT COUNT(*) FROM utilisateurs WHERE statut='active') AS utilisateurs_actifs,
               (SELECT COUNT(*) FROM messages WHERE DATE(date_envoi)=CURDATE()) AS messages_jour,
               (SELECT COUNT(*) FROM signalements WHERE statut IN ('new','in_progress')) AS signalements_ouverts`),
      query(`SELECT r.nom_region, COUNT(DISTINCT a.id_annonce) AS annonces, COUNT(DISTINCT c.id_candidature) AS candidatures
             FROM regions r
             LEFT JOIN villes v ON v.id_region = r.id_region
             LEFT JOIN annonces a ON a.id_ville = v.id_ville
             LEFT JOIN candidatures c ON c.id_annonce = a.id_annonce
             GROUP BY r.id_region
             ORDER BY annonces DESC`),
    ]);
    res.json({ versements, objectifs, configuration, performance: performance[0] || {}, statistiquesColocation: statsColoc });
  } catch (err) {
    next(err);
  }
}

async function backofficePerformance(req, res, next) {
  try {
    const [summary, tauxValidation, contratsMois, chiffreAffairesMois, candidaturesMois] = await Promise.all([
      query(`SELECT
               (SELECT COUNT(*) FROM annonces WHERE statut='active') AS annonces_actives,
               (SELECT COUNT(*) FROM utilisateurs WHERE statut='active') AS utilisateurs_actifs,
               (SELECT COUNT(*) FROM messages WHERE DATE(date_envoi)=CURDATE()) AS messages_jour,
               (SELECT COUNT(*) FROM signalements WHERE statut IN ('new','in_progress')) AS signalements_ouverts
             `),
      query(`SELECT ROUND(100 * SUM(CASE WHEN statut = 'active' THEN 1 ELSE 0 END) / NULLIF(COUNT(*), 0), 0) AS taux_validation FROM annonces`),
      query(`SELECT COUNT(*) AS contrats_mois FROM contrats WHERE MONTH(date_creation) = MONTH(CURDATE()) AND YEAR(date_creation) = YEAR(CURDATE())`),
      query(`SELECT COALESCE(SUM(montant_recu), 0) AS chiffre_affaires_mois FROM paiements WHERE MONTH(date_paiement) = MONTH(CURDATE()) AND YEAR(date_paiement) = YEAR(CURDATE()) AND statut IN ('conforme','valide')`),
      query(`SELECT COUNT(*) AS candidatures_mois FROM candidatures WHERE MONTH(date_creation) = MONTH(CURDATE()) AND YEAR(date_creation) = YEAR(CURDATE())`),
    ])

    res.json({
      annonces_actives: Number(summary[0]?.annonces_actives || 0),
      utilisateurs_actifs: Number(summary[0]?.utilisateurs_actifs || 0),
      messages_jour: Number(summary[0]?.messages_jour || 0),
      signalements_ouverts: Number(summary[0]?.signalements_ouverts || 0),
      taux_validation: Number(tauxValidation[0]?.taux_validation || 0),
      contrats_mois: Number(contratsMois[0]?.contrats_mois || 0),
      chiffre_affaires_mois: Number(chiffreAffairesMois[0]?.chiffre_affaires_mois || 0),
      candidatures_mois: Number(candidaturesMois[0]?.candidatures_mois || 0),
    });
  } catch (err) {
    next(err);
  }
}

async function backofficePaiements(req, res, next) {
  try {
    const rows = await query(`
      SELECT p.*, u.nom, u.prenom, a.titre AS annonce_titre
      FROM paiements p
      JOIN utilisateurs u ON u.id_utilisateur = p.id_utilisateur
      LEFT JOIN annonces a ON a.id_annonce = p.id_annonce
      ORDER BY p.date_paiement DESC
      LIMIT 300
    `)
    res.json(rows)
  } catch (err) {
    next(err)
  }
}

async function updatePaiementStatus(req, res, next) {
  try {
    const paiementId = Number(req.params.id);
    if (!/^\d+$/.test(req.params.id) || !Number.isSafeInteger(paiementId) || paiementId <= 0) {
      return res.status(400).json({ message: 'Identifiant de paiement invalide.' });
    }
    const { statut } = req.body;
    const allowed = ['a-verifier', 'conforme', 'non-conforme', 'en_attente', 'valide', 'echoue'];
    if (!allowed.includes(statut)) {
      return res.status(400).json({ message: 'Statut invalide.' });
    }
    const paymentRows = await query('SELECT id_paiement, id_contrat, moyen_paiement, reference_operateur FROM paiements WHERE id_paiement = ? LIMIT 1', [paiementId]);
    if (!paymentRows.length) {
      return res.status(404).json({ message: 'Paiement introuvable.' });
    }
    if (paymentRows[0].moyen_paiement === 'Orange Money' && /^CK-/i.test(paymentRows[0].reference_operateur || '')) {
      return res.status(409).json({ message: 'Les paiements Orange Money sont mis à jour uniquement après confirmation par l’opérateur.' });
    }
    await query('UPDATE paiements SET statut = ? WHERE id_paiement = ?', [statut, paiementId]);
    if (paymentRows[0].id_contrat && ['conforme', 'valide'].includes(statut)) {
      const contractId = Number(paymentRows[0].id_contrat);
      const parties = await query(
        "SELECT DISTINCT id_utilisateur FROM parties_contrats WHERE id_contrat = ? AND id_utilisateur IS NOT NULL AND role LIKE '%coloc%'",
        [contractId]
      );
      const paid = await query(
        `SELECT DISTINCT id_utilisateur FROM paiements
          WHERE id_contrat = ? AND service_type = 'contrat' AND statut IN ('conforme','valide')`,
        [contractId]
      );
      const paidIds = new Set(paid.map((row) => Number(row.id_utilisateur)));
      if (parties.length && parties.every((party) => paidIds.has(Number(party.id_utilisateur)))) {
        await query(
          "UPDATE contrats SET statut = 'emis', date_emission = COALESCE(date_emission, NOW()) WHERE id_contrat = ?",
          [contractId]
        );
      }
    }
    await logAction(req, 'Correction', 'paiement', paiementId, { statut });
    res.json({ message: 'Paiement mis à jour.' });
  } catch (err) {
    next(err);
  }
}

async function saveConfiguration(req, res, next) {
  try {
    await ensureBackofficeSchema();
    const { cle, valeur } = req.body;
    if (!cle) return res.status(400).json({ message: 'Cle requise.' });
    if (cle === MAINTENANCE_CONFIG_KEY) {
      return res.status(403).json({ message: 'Utilisez le contrôle dédié au super-administrateur pour modifier le mode maintenance.' });
    }
    if (cle === PARTNER_PRICING_CONFIG_KEY) {
      return res.status(403).json({ message: 'Utilisez le contrôle dédié au super-administrateur pour modifier les tarifs partenaires.' });
    }
    await query(
      'INSERT INTO configuration_backoffice (cle, valeur) VALUES (?, ?) ON DUPLICATE KEY UPDATE valeur = VALUES(valeur), date_modification = NOW()',
      [cle, JSON.stringify(valeur ?? null)]
    );
    await logAction(req, 'Correction', 'configuration', null, { cle });
    res.json({ message: 'Configuration enregistree.' });
  } catch (err) {
    next(err);
  }
}

async function updateMaintenanceMode(req, res, next) {
  try {
    const { maintenanceMode } = req.body;
    if (typeof maintenanceMode !== 'boolean') {
      return res.status(400).json({ message: 'Le mode maintenance doit être activé ou désactivé.' });
    }

    await persistMaintenanceMode(maintenanceMode);
    await logAction(req, maintenanceMode ? 'Activation maintenance' : 'Désactivation maintenance', 'site', null, {
      maintenanceMode,
    });
    res.json({
      maintenanceMode,
      message: maintenanceMode ? 'Mode maintenance activé.' : 'Mode maintenance désactivé.',
    });
  } catch (err) {
    next(err);
  }
}

async function saveObjectif(req, res, next) {
  try {
    await ensureBackofficeSchema();
    const { libelle, objectif = 0, realise = 0, periode = 'mois', statut = 'actif' } = req.body;
    let id = req.params.id;
    if (!libelle) return res.status(400).json({ message: 'Libelle requis.' });
    if (id) {
      await query('UPDATE objectifs_equipe SET libelle=?, objectif=?, realise=?, periode=?, statut=? WHERE id_objectif=?', [libelle, objectif, realise, periode, statut, id]);
    } else {
      id = await insertAndGetId('INSERT INTO objectifs_equipe (libelle, objectif, realise, periode, statut) VALUES (?, ?, ?, ?, ?)', [libelle, objectif, realise, periode, statut]);
    }
    await logAction(req, 'Correction', 'objectif', id, { libelle, objectif, realise });
    res.json({ id_objectif: Number(id), message: 'Objectif enregistre.' });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  dashboard,
  queue,
  members,
  memberDetails,
  stats,
  moderateAnnonce,
  moderateMember,
  moderateMemberVerification,
  signalements,
  signalementConversation,
  updateSignalement,
  warningReasons,
  sendWarning,
  conversations,
  conversationMessages,
  contactMessages,
  deleteContactMessage,
  replyContactMessage,
  journal,
  deleteJournalEntry,
  suiviMissions,
  servicesCkoo,
  createServiceCkoo,
  updateServiceCkoo,
  deleteServiceCkoo,
  boosters,
  createBooster,
  updateBooster,
  deleteBooster,
  backofficePaiements,
  updatePaiementStatus,
  contrats,
  contratDetails,
  saveContrat,
  contratAction,
  partenaireRequests,
  updatePartenaireRequest,
  deletePartenaireRequest,
  statistiquesColocation,
  partnerPricing,
  updatePartnerPricing,
  uploadPartenaireLogo,
  partenaires,
  createPartenaire,
  updatePartenaire,
  deletePartenaire,
  partenairesStats,
  administration,
  backofficePerformance,
  saveConfiguration,
  updateMaintenanceMode,
  createMember,
  updateMember,
  deleteMember,
  saveObjectif,
};
