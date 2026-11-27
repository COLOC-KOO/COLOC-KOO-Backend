const { query, insertAndGetId } = require('../Services/db.service');
const { normalizeCitySearchTerm } = require('../Services/searchNormalization.service');
const {
  ensureAcceptedColocDiscussionGroup,
  notifyAcceptedColocGroup,
  closeRejectedCandidateGroups,
} = require('../Services/accepted-coloc-group.service');
const { ensureContractContent } = require('./meta.controller');
const { insertInApp } = require('../Services/notify.service');
const mail = require('../Services/mail.service');
const { sendContractDocuments } = require('../Services/contract-pdf.service');

const PROGRESS_STEPS = [
  { key: 'envoyee', label: 'Envoyee' },
  { key: 'recu', label: 'Recu' },
  { key: 'dossier', label: 'Dossier' },
  { key: 'signature', label: 'Signature' },
  { key: 'convention', label: 'Convention' },
];

const STATUS_ALIASES = {
  en_attente: 'envoyee',
  acceptee: 'signature',
  constituee: 'convention',
  refusee: 'refusee',
};

function normalizeStatus(statut) {
  return STATUS_ALIASES[statut] || statut || 'envoyee';
}

function isDuplicateCandidatureError(err) {
  return err?.code === 'ER_DUP_ENTRY' && String(err?.message || '').includes('uniq_candidatures_user_annonce');
}

const ROLE_QUERY_ALIASES = {
  colocataire: 'coloc',
  coloc: 'coloc',
  proprietaire: 'proprio',
  propriétaire: 'proprio',
  proprio: 'proprio',
  agent: 'agent',
  admin: 'admin',
  superadmin: 'super_admin',
  super_admin: 'super_admin',
  moderator: 'moderator',
  moderateur: 'moderator',
  modérateur: 'moderator',
};

const PUBLIC_ROLE_LABELS = {
  coloc: 'colocataire',
  proprio: 'proprietaire',
  agent: 'agent',
  admin: 'admin',
  super_admin: 'super_admin',
  moderator: 'moderateur',
};

function mapCandidature(row, membres = []) {
  const normalized = normalizeStatus(row.statut);
  const currentIndex = PROGRESS_STEPS.findIndex(step => step.key === normalized);
  return {
    ...row,
    statut: normalized,
    statut_original: row.statut,
    progression: PROGRESS_STEPS.map((step, index) => ({
      ...step,
      done: currentIndex >= index,
      current: currentIndex === index,
    })),
    progressionIndex: Math.max(currentIndex, 0),
    membres,
  };
}

async function getAnnonceOwner(annonceId) {
  const rows = await query('SELECT id_utilisateur, titre FROM annonces WHERE id_annonce = ? LIMIT 1', [annonceId]);
  return rows[0] || null;
}

function canManageCandidature(reqUser, ownerId) {
  const userId = Number(reqUser?.id ?? reqUser?.id_utilisateur ?? reqUser?.userId ?? reqUser?.sub);
  const ownerUserId = Number(ownerId);

  if (Number.isInteger(userId) && Number.isInteger(ownerUserId) && userId === ownerUserId) {
    return true;
  }

  const role = String(reqUser?.role || reqUser?.poste || '').toLowerCase();
  return ['super_admin', 'admin', 'moderator'].includes(role);
}

async function ensureEquipeForAnnonce(annonceId, annonceTitre) {
  const existing = await query('SELECT id_equipe FROM equipes WHERE id_annonce = ? LIMIT 1', [annonceId]);
  if (existing.length) return existing[0].id_equipe;

  const equipeNom = `Equipe ${annonceTitre || `Annonce ${annonceId}`}`.slice(0, 255);
  return insertAndGetId('INSERT INTO equipes (id_annonce, nom, statut) VALUES (?, ?, ?)', [annonceId, equipeNom, 'forming']);
}

async function rememberSearchLocation(userId, location) {
  if (!userId || !location) return;
  const normalized = String(location).trim();
  if (!normalized) return;

  const [city] = await query('SELECT id_ville FROM villes WHERE LOWER(nom_ville) = LOWER(?) LIMIT 1', [normalized]).catch(() => []);
  const cityId = city?.id_ville || null;
  const existing = await query(
    `SELECT id FROM recherches_sauvegardees
     WHERE id_utilisateur = ?
       AND (
         (? IS NOT NULL AND id_ville = ?)
         OR LOWER(COALESCE(quartier, nom, '')) = LOWER(?)
       )
     LIMIT 1`,
    [userId, cityId, cityId, normalized]
  ).catch(() => []);

  if (existing.length) {
    await query(
      'UPDATE recherches_sauvegardees SET nom = ?, id_ville = COALESCE(?, id_ville), quartier = ?, est_actif = 1, date_creation = NOW() WHERE id = ?',
      [`Recherche ${normalized}`, cityId, normalized, existing[0].id]
    ).catch(() => {});
    return;
  }

  await query(
    'INSERT INTO recherches_sauvegardees (id_utilisateur, nom, id_ville, quartier, est_actif) VALUES (?, ?, ?, ?, 1)',
    [userId, `Recherche ${normalized}`, cityId, normalized]
  ).catch(() => {});
}

async function listMine(req, res, next) {
  try {
    const rows = await query(
      `
      SELECT c.id_candidature, c.id_utilisateur, c.id_annonce, c.message, c.statut, c.date_creation, c.date_modification,
             a.titre, a.quartier, a.id_annonce AS annonce_id, ch.prix_loyer
      FROM candidatures c
      LEFT JOIN annonces a ON a.id_annonce = c.id_annonce
      LEFT JOIN chambres ch ON ch.id_annonce = a.id_annonce
      WHERE c.id_utilisateur = ?
      ORDER BY c.date_creation DESC
      `,
      [req.user.id]
    );

    const ids = rows.map(row => row.id_candidature);
    const membresRows = ids.length ? await query(
      `SELECT * FROM candidature_membres WHERE id_candidature IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
      ids
    ) : [];
    res.json(rows.map(row => mapCandidature(row, membresRows.filter(m => m.id_candidature === row.id_candidature))));
  } catch (err) {
    next(err);
  }
}

async function listAll(req, res, next) {
  try {
    const { startDate, endDate } = req.query;
    const validDate = (value) => {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const parsed = new Date(`${value}T00:00:00.000Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    };
    if ((startDate || endDate) && (!validDate(startDate) || !validDate(endDate) || startDate > endDate)) {
      return res.status(400).json({ message: 'Période invalide.' });
    }
    const dateFilter = startDate && endDate ? 'WHERE DATE(c.date_creation) BETWEEN ? AND ?' : '';
    const params = startDate && endDate ? [startDate, endDate] : [];
    const rows = await query(
      `
      SELECT c.id_candidature, c.id_utilisateur, c.id_annonce, c.message, c.statut, c.date_creation, c.date_modification,
             a.titre, a.quartier, a.id_annonce AS annonce_id, ch.prix_loyer,
             (
               SELECT e.id_equipe
               FROM equipes e
               JOIN membres_equipes me ON me.id_equipe = e.id_equipe
               WHERE e.id_annonce = c.id_annonce AND me.id_utilisateur = c.id_utilisateur
               ORDER BY e.date_creation DESC
               LIMIT 1
             ) AS equipe_id,
             (
               SELECT e.nom
               FROM equipes e
               JOIN membres_equipes me ON me.id_equipe = e.id_equipe
               WHERE e.id_annonce = c.id_annonce AND me.id_utilisateur = c.id_utilisateur
               ORDER BY e.date_creation DESC
               LIMIT 1
             ) AS equipe_nom,
             u.nom, u.prenom, u.email, u.telephone, u.profile_picture
      FROM candidatures c
      LEFT JOIN annonces a ON a.id_annonce = c.id_annonce
      LEFT JOIN chambres ch ON ch.id_annonce = a.id_annonce
      LEFT JOIN utilisateurs u ON u.id_utilisateur = c.id_utilisateur
      ${dateFilter}
      ORDER BY c.date_creation DESC
      LIMIT ${dateFilter ? 2000 : 500}
      `,
      params
    );

    const ids = rows.map(row => row.id_candidature);
    const membresRows = ids.length ? await query(
      `SELECT * FROM candidature_membres WHERE id_candidature IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
      ids
    ) : [];
    res.json(rows.map(row => mapCandidature(row, membresRows.filter(m => m.id_candidature === row.id_candidature))));
  } catch (err) {
    next(err);
  }
}

async function listProfilsParVille(req, res, next) {
  try {
    const ville = String(req.query.ville || '').trim();
    const q = String(req.query.q || '').trim();
    const profession = String(req.query.profession || '').trim();
    const maxAge = Number(req.query.maxAge || 0);
    const months = Math.min(Math.max(Number(req.query.months || 3), 1), 12);
    const includeAllRoles = ['1', 'true', 'oui', 'yes'].includes(String(req.query.includeAllRoles || '').toLowerCase());
    const requestedRoles = String(req.query.roles || '')
      .split(',')
      .map((role) => ROLE_QUERY_ALIASES[role.trim().toLowerCase()] || role.trim().toLowerCase())
      .filter(Boolean);

    if (!ville) {
      return res.status(400).json({ message: 'Ville requise.' });
    }

    const villeNormalisee = normalizeCitySearchTerm(ville);
    await rememberSearchLocation(req.user?.id, villeNormalisee);

    const placeLike = `%${villeNormalisee}%`;
    const roleClause = requestedRoles.length > 0 && !includeAllRoles
      ? ` AND LOWER(r.nom_role) IN (${requestedRoles.map(() => '?').join(',')})`
      : '';
    const profileClauses = [];
    const profileValues = [];
    if (q) {
      profileClauses.push('(LOWER(u.nom) LIKE ? OR LOWER(u.prenom) LIKE ? OR LOWER(u.bio) LIKE ?)');
      profileValues.push(`%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`);
    }
    if (profession) {
      profileClauses.push('LOWER(u.profession) LIKE ?');
      profileValues.push(`%${profession.toLowerCase()}%`);
    }
    if (maxAge > 0) {
      profileClauses.push('u.age IS NOT NULL AND u.age <= ?');
      profileValues.push(maxAge);
    }
    const profileClause = profileClauses.length ? ` AND ${profileClauses.join(' AND ')}` : '';
    const roleValues = requestedRoles.length > 0 && !includeAllRoles ? requestedRoles : [];

    const rows = await query(
      `
      SELECT
        base.id_utilisateur,
        MAX(base.nom) AS nom,
        MAX(base.prenom) AS prenom,
        MAX(base.email) AS email,
        MAX(base.telephone) AS telephone,
        MAX(base.age) AS age,
        MAX(base.bio) AS bio,
        MAX(base.profile_picture) AS profile_picture,
        MAX(base.profession) AS profession,
        MAX(base.role_key) AS role_key,
        MAX(base.est_verifie) AS est_verifie,
        MAX(base.date_inscription) AS date_inscription,
        MAX(base.ville_actuelle_nom) AS ville_actuelle_nom,
        MAX(base.ville_origine_nom) AS ville_origine_nom,
        GROUP_CONCAT(DISTINCT base.ville_recherchee ORDER BY base.ville_recherchee SEPARATOR ', ') AS ville_recherchee,
        SUM(base.demandes_count) AS demandes_count,
        MAX(base.derniere_demande) AS derniere_demande,
        GROUP_CONCAT(DISTINCT base.annonce_titre ORDER BY base.derniere_demande DESC SEPARATOR '||') AS annonces_demandees,
        GROUP_CONCAT(DISTINCT base.source ORDER BY base.source SEPARATOR ',') AS sources
      FROM (
        SELECT
          u.id_utilisateur, u.nom, u.prenom, u.email, u.telephone, u.age, u.bio, u.profile_picture,
          u.profession, r.nom_role AS role_key, u.est_verifie, u.date_inscription,
          v_act.nom_ville AS ville_actuelle_nom, v_orig.nom_ville AS ville_origine_nom,
          COALESCE(a.quartier, v.nom_ville) AS ville_recherchee,
          COUNT(DISTINCT c.id_candidature) AS demandes_count,
          MAX(c.date_creation) AS derniere_demande,
          a.titre AS annonce_titre,
          'candidature' AS source
        FROM candidatures c
        JOIN utilisateurs u ON u.id_utilisateur = c.id_utilisateur
        JOIN roles r ON r.id_role = u.id_role
        JOIN annonces a ON a.id_annonce = c.id_annonce
        JOIN villes v ON v.id_ville = a.id_ville
        LEFT JOIN villes v_act ON v_act.id_ville = u.ville_actuelle
        LEFT JOIN villes v_orig ON v_orig.id_ville = u.ville_origine
        WHERE u.statut = ?
          AND c.date_creation >= DATE_SUB(NOW(), INTERVAL ? MONTH)
          AND (LOWER(v.nom_ville) LIKE ? OR LOWER(COALESCE(a.quartier, '')) LIKE ? OR LOWER(COALESCE(a.adresse_exacte, '')) LIKE ? OR LOWER(COALESCE(a.titre, '')) LIKE ?)
          ${roleClause}
          ${profileClause}
        GROUP BY u.id_utilisateur, a.id_annonce

        UNION ALL

        SELECT
          u.id_utilisateur, u.nom, u.prenom, u.email, u.telephone, u.age, u.bio, u.profile_picture,
          u.profession, r.nom_role AS role_key, u.est_verifie, u.date_inscription,
          v_act.nom_ville AS ville_actuelle_nom, v_orig.nom_ville AS ville_origine_nom,
          COALESCE(sr.quartier, v.nom_ville, sr.nom) AS ville_recherchee,
          0 AS demandes_count,
          MAX(sr.date_creation) AS derniere_demande,
          NULL AS annonce_titre,
          'recherche' AS source
        FROM recherches_sauvegardees sr
        JOIN utilisateurs u ON u.id_utilisateur = sr.id_utilisateur
        JOIN roles r ON r.id_role = u.id_role
        LEFT JOIN villes v ON v.id_ville = sr.id_ville
        LEFT JOIN villes v_act ON v_act.id_ville = u.ville_actuelle
        LEFT JOIN villes v_orig ON v_orig.id_ville = u.ville_origine
        WHERE u.statut = ?
          AND sr.est_actif = 1
          AND sr.date_creation >= DATE_SUB(NOW(), INTERVAL ? MONTH)
          AND (LOWER(COALESCE(v.nom_ville, '')) LIKE ? OR LOWER(COALESCE(sr.quartier, '')) LIKE ? OR LOWER(COALESCE(sr.nom, '')) LIKE ?)
          ${roleClause}
          ${profileClause}
        GROUP BY u.id_utilisateur, sr.id

        UNION ALL

        SELECT
          u.id_utilisateur, u.nom, u.prenom, u.email, u.telephone, u.age, u.bio, u.profile_picture,
          u.profession, r.nom_role AS role_key, u.est_verifie, u.date_inscription,
          v_act.nom_ville AS ville_actuelle_nom, v_orig.nom_ville AS ville_origine_nom,
          COALESCE(a.quartier, v.nom_ville) AS ville_recherchee,
          0 AS demandes_count,
          MAX(a.date_creation) AS derniere_demande,
          a.titre AS annonce_titre,
          'annonce' AS source
        FROM annonces a
        JOIN utilisateurs u ON u.id_utilisateur = a.id_utilisateur
        JOIN roles r ON r.id_role = u.id_role
        JOIN villes v ON v.id_ville = a.id_ville
        LEFT JOIN villes v_act ON v_act.id_ville = u.ville_actuelle
        LEFT JOIN villes v_orig ON v_orig.id_ville = u.ville_origine
        WHERE u.statut = ?
          AND a.date_creation >= DATE_SUB(NOW(), INTERVAL ? MONTH)
          AND a.statut IN ('active', 'valide', 'validee', 'en_attente', 'pending')
          AND (LOWER(v.nom_ville) LIKE ? OR LOWER(COALESCE(a.quartier, '')) LIKE ? OR LOWER(COALESCE(a.adresse_exacte, '')) LIKE ? OR LOWER(COALESCE(a.titre, '')) LIKE ?)
          ${roleClause}
          ${profileClause}
        GROUP BY u.id_utilisateur, a.id_annonce
      ) base
      GROUP BY base.id_utilisateur
      ORDER BY derniere_demande DESC
      LIMIT 200
      `,
      [
        'active', months, placeLike, placeLike, placeLike, placeLike, ...roleValues, ...profileValues,
        'active', months, placeLike, placeLike, placeLike, ...roleValues, ...profileValues,
        'active', months, placeLike, placeLike, placeLike, placeLike, ...roleValues, ...profileValues,
      ]
    );

    const isAuthenticated = Boolean(req.user);
    res.json({
      ville,
      months,
      total: rows.length,
      profiles: rows.map((row) => ({
        id_utilisateur: row.id_utilisateur,
        nom: row.nom,
        prenom: row.prenom,
        age: row.age,
        bio: row.bio,
        profile_picture: row.profile_picture,
        profession: row.profession,
        poste: PUBLIC_ROLE_LABELS[row.role_key] || row.role_key,
        role: row.role_key,
        est_verifie: Boolean(row.est_verifie),
        date_inscription: row.date_inscription,
        ville_actuelle: row.ville_actuelle_nom,
        ville_origine: row.ville_origine_nom,
        ville_recherchee: row.ville_recherchee,
        demandes_count: Number(row.demandes_count || 0),
        derniere_demande: row.derniere_demande,
        annonces_demandees: row.annonces_demandees ? String(row.annonces_demandees).split('||') : [],
        sources: row.sources ? String(row.sources).split(',') : [],
        email: isAuthenticated ? row.email : null,
        telephone: isAuthenticated ? row.telephone : null,
      })),
    });
  } catch (err) {
    next(err);
  }
}

async function create(req, res, next) {
  try {
    const { id_annonce, message, statut = 'envoyee', membres = [] } = req.body;
    
    if (!id_annonce) {
      return res.status(400).json({ message: 'Annonce requise.' });
    }

    if (!req.user || !req.user.id) {
      return res.status(401).json({ message: 'Utilisateur non authentifié.' });
    }

    const annonce = await getAnnonceOwner(id_annonce);
    if (!annonce) {
      return res.status(404).json({ message: 'Annonce introuvable.' });
    }

    const existing = await query(
      `SELECT COUNT(*) as count 
       FROM candidatures 
       WHERE id_utilisateur = ? AND id_annonce = ?`,
      [req.user.id, id_annonce]
    );

    if (existing[0].count > 0) {
      return res.status(400).json({ 
        message: 'Vous avez déjà postulé à cette annonce.'
      });
    }

    let id;
    try {
      id = await insertAndGetId(
        `INSERT INTO candidatures (id_utilisateur, id_annonce, message, statut) VALUES (?, ?, ?, ?)`,
        [req.user.id, id_annonce, message || null, normalizeStatus(statut)]
      );
    } catch (err) {
      if (isDuplicateCandidatureError(err)) {
        return res.status(409).json({
          message: 'Vous avez déjà postulé à cette annonce.'
        });
      }
      throw err;
    }

    try {
      const notifTitle = 'Nouvelle candidature sur votre annonce';
      const notifText = `Un colocataire a postulé à votre annonce « ${annonce.titre || 'votre annonce'} ».`;
      const notifLink = `/annonces/${id_annonce}`;
      await insertInApp(annonce.id_utilisateur, 'candidature', notifTitle, notifText, notifLink);
    } catch (notifError) {
      console.error('❌ Erreur notification propriétaire:', notifError);
    }

    const created = await query('SELECT * FROM candidatures WHERE id_candidature = ? LIMIT 1', [id]);
    res.status(201).json(mapCandidature(created[0]));
  } catch (err) {
    next(err);
  }
}

async function updateMine(req, res, next) {
  try {
    const { message, statut } = req.body;
    const sets = [];
    const values = [];
    if (message !== undefined) {
      sets.push('message = ?');
      values.push(message);
    }
    if (statut !== undefined) {
      sets.push('statut = ?');
      values.push(normalizeStatus(statut));
    }
    if (sets.length === 0) {
      return res.status(400).json({ message: 'Aucune modification fournie.' });
    }
    values.push(req.params.id, req.user.id);
    await query(`UPDATE candidatures SET ${sets.join(', ')} WHERE id_candidature = ? AND id_utilisateur = ?`, values);
    res.json({ message: 'Candidature mise a jour.' });
  } catch (err) {
    next(err);
  }
}

async function updateStatus(req, res, next) {
  try {
    const { statut } = req.body;
    await query('UPDATE candidatures SET statut = ? WHERE id_candidature = ?', [normalizeStatus(statut), req.params.id]);
    res.json({ message: 'Statut mis a jour.' });
  } catch (err) {
    next(err);
  }
}

async function remove(req, res, next) {
  try {
    const candidatureId = Number(req.params.id);
    if (!Number.isInteger(candidatureId)) {
      return res.status(400).json({ message: 'Candidature invalide.' });
    }

    const candidatureRows = await query(
      `SELECT c.id_candidature, c.id_annonce, c.id_utilisateur, a.id_utilisateur AS owner_id
       FROM candidatures c
       LEFT JOIN annonces a ON a.id_annonce = c.id_annonce
       WHERE c.id_candidature = ? LIMIT 1`,
      [candidatureId]
    );

    if (!candidatureRows.length) {
      return res.status(404).json({ message: 'Candidature introuvable.' });
    }

    const candidature = candidatureRows[0];
    const currentUserId = Number(req.user?.id ?? req.user?.id_utilisateur ?? req.user?.userId ?? req.user?.sub);
    const userRole = String(req.user?.role || req.user?.poste || '').toLowerCase();
    const canDelete = currentUserId === Number(candidature.owner_id)
      || currentUserId === Number(candidature.id_utilisateur)
      || ['super_admin', 'superadmin', 'admin', 'moderator', 'moderateur'].includes(userRole);

    if (!canDelete) {
      return res.status(403).json({ message: 'Vous ne pouvez pas supprimer cette candidature.' });
    }

    await query('DELETE FROM candidature_membres WHERE id_candidature = ?', [candidatureId]);
    await query('DELETE FROM candidatures WHERE id_candidature = ?', [candidatureId]);

    res.json({ message: 'Candidature supprimée.' });
  } catch (err) {
    next(err);
  }
}

async function decide(req, res, next) {
  try {
    console.log("1. Début decide", req.params.id, req.body.action);
    const candidatureId = Number(req.params.id);
    const { action, message } = req.body;
    if (!Number.isInteger(candidatureId)) {
      return res.status(400).json({ message: 'Candidature invalide.' });
    }
    if (!['accept', 'refuse', 'discuss'].includes(action)) {
      return res.status(400).json({ message: 'Action invalide.' });
    }

    const candidatureRows = await query(
      `SELECT c.id_candidature, c.id_annonce, c.id_utilisateur, c.statut, a.id_utilisateur AS owner_id, a.titre
       FROM candidatures c
       LEFT JOIN annonces a ON a.id_annonce = c.id_annonce
       WHERE c.id_candidature = ? LIMIT 1`,
      [candidatureId]
    );

    if (!candidatureRows.length) {
      return res.status(404).json({ message: 'Candidature introuvable.' });
    }

    const candidature = candidatureRows[0];
    const currentUserId = Number(req.user?.id ?? req.user?.id_utilisateur ?? req.user?.userId ?? req.user?.sub);
    if (!Number.isInteger(currentUserId)) {
      return res.status(401).json({ message: 'Utilisateur non authentifie.' });
    }

    const isCandidate = currentUserId === Number(candidature.id_utilisateur);

    if (action === 'discuss') {
      const destinataireId = isCandidate ? Number(candidature.owner_id) : Number(candidature.id_utilisateur);
      const contenu = message || `Bonjour, je souhaite discuter de votre candidature pour l'annonce ${candidature.titre || candidature.id_annonce}.`;
      const conversationId = await insertAndGetId(
        `INSERT INTO messages (id_expediteur, id_destinataire, id_annonce, sujet, contenu)
         VALUES (?, ?, ?, ?, ?)`,
        [currentUserId, destinataireId, candidature.id_annonce, 'Discussion candidature', contenu]
      );
      await insertInApp(
        destinataireId,
        'message',
        'Nouvelle discussion',
        contenu.slice(0, 255),
        `/compte?tab=conversations`
      );
      return res.json({ message: 'Discussion lancée.', conversationId });
    }

    if (!canManageCandidature(req.user, candidature.owner_id)) {
      return res.status(403).json({ message: 'Vous ne pouvez pas gérer cette candidature.' });
    }

    console.log("2. Candidature trouvée, gestion autorisée");
    const equipeId = await ensureEquipeForAnnonce(candidature.id_annonce, candidature.titre);
    console.log("2b. equipeId résolu:", equipeId);

    if (action === 'accept') {
      const wasAlreadyValidated = ['signature', 'acceptee'].includes(String(candidature.statut));

      console.log("3. Avant UPDATE candidatures");
      await query('UPDATE candidatures SET statut = ? WHERE id_candidature = ?', [normalizeStatus('acceptee'), candidatureId]);
      console.log("3b. UPDATE candidatures OK");

      console.log("4. Avant UPDATE equipes");
      await query('UPDATE equipes SET statut = ? WHERE id_equipe = ?', ['selected', equipeId]);
      console.log("4b. UPDATE equipes OK");

      console.log("5. Avant INSERT membres_equipes");
      await query(
        `INSERT INTO membres_equipes (id_equipe, id_utilisateur, statut)
         VALUES (?, ?, 'accepted')
         ON DUPLICATE KEY UPDATE statut = VALUES(statut)`,
        [equipeId, candidature.id_utilisateur]
      );
      console.log("5b. INSERT membres_equipes OK");

      let discussionGroup = null;
      try {
        console.log("6. Avant ensureAcceptedColocDiscussionGroup");
        discussionGroup = await ensureAcceptedColocDiscussionGroup({
          annonceId: candidature.id_annonce,
          ownerId: candidature.owner_id,
          annonceTitre: candidature.titre,
        });
        console.log("6b. ensureAcceptedColocDiscussionGroup OK", discussionGroup?.id);

        if (!wasAlreadyValidated) {
          console.log("7. Avant notifyAcceptedColocGroup");
          await notifyAcceptedColocGroup({
            group: discussionGroup,
            realtime: req.app.get('realtime'),
          });
          console.log("7b. notifyAcceptedColocGroup OK");
        }
      } catch (groupError) {
        console.error('❌ Erreur groupe de discussion:', groupError);
      }

      console.log("8. Envoi réponse finale accept");
      return res.json({ message: 'Candidature acceptée.', equipeId, discussionGroup });
    }

    if (action === 'refuse') {
      console.log("3. Avant UPDATE candidatures (refuse)");
      await query('UPDATE candidatures SET statut = ? WHERE id_candidature = ?', [normalizeStatus('refusee'), candidatureId]);
      console.log("4. Avant UPDATE equipes (refuse)");
      await query('UPDATE equipes SET statut = ? WHERE id_equipe = ?', ['rejected', equipeId]);
      console.log("5. Avant INSERT membres_equipes (refuse)");
      await query(
        `INSERT INTO membres_equipes (id_equipe, id_utilisateur, statut)
         VALUES (?, ?, 'refused')
         ON DUPLICATE KEY UPDATE statut = VALUES(statut)`,
        [equipeId, candidature.id_utilisateur]
      );
      console.log("5b. INSERT membres_equipes OK (refuse)");
      try {
        console.log("6. Avant closeRejectedCandidateGroups");
        await closeRejectedCandidateGroups({
          annonceId: candidature.id_annonce,
          candidateId: candidature.id_utilisateur,
          realtime: req.app.get('realtime'),
        });
        console.log("6b. closeRejectedCandidateGroups OK");
      } catch (groupError) {
        console.error('❌ Erreur clôture groupe refusé:', groupError);
      }
      console.log("8. Envoi réponse finale refuse");
      return res.json({ message: 'Candidature refusée.', equipeId });
    }
  } catch (err) {
    console.error("❌ ERREUR decide():", err);
    next(err);
  }
}

async function launchColocation(req, res, next) {
  try {
    console.log("L1. Début launchColocation, id:", req.params.id);
    const annonceId = Number(req.params.id);
    const rows = await query(
      `SELECT a.id_annonce, a.id_utilisateur, a.titre, a.total_colocataires
       FROM annonces a
       WHERE a.id_annonce = ? LIMIT 1`,
      [annonceId]
    );
    console.log("L2. Annonce trouvée:", rows.length);

    if (!rows.length) {
      console.log("L2b. Annonce introuvable, 404");
      return res.status(404).json({ message: 'Annonce introuvable.' });
    }

    const annonce = rows[0];
    const currentUserId = Number(req.user?.id ?? req.user?.id_utilisateur ?? req.user?.userId ?? req.user?.sub);
    const userRole = String(req.user?.role || req.user?.poste || '').toLowerCase();
    const canLaunch = currentUserId === Number(annonce.id_utilisateur)
      || ['super_admin', 'superadmin', 'admin', 'moderator', 'moderateur'].includes(userRole);

    console.log("L3. canLaunch:", canLaunch, "| currentUserId:", currentUserId, "| owner:", annonce.id_utilisateur, "| role:", userRole);

    if (!canLaunch) {
      console.log("L3b. Refus 403");
      return res.status(403).json({ message: 'Vous ne pouvez pas lancer cette colocation.' });
    }

    const acceptedStatuses = [...new Set(['acceptee', normalizeStatus('acceptee')])];
    console.log("L4. acceptedStatuses:", acceptedStatuses);

    const accepted = await query(
      `SELECT c.id_candidature, c.id_utilisateur, c.id_annonce, u.nom, u.prenom, u.email
       FROM candidatures c
       LEFT JOIN utilisateurs u ON u.id_utilisateur = c.id_utilisateur
       WHERE c.id_annonce = ? AND c.statut IN (${acceptedStatuses.map(() => '?').join(', ')})
       ORDER BY c.date_creation ASC`,
      [annonceId, ...acceptedStatuses]
    );
    console.log("L5. accepted.length:", accepted.length);

    const requiredCount = Number(annonce.total_colocataires) || 3;
    console.log("L5b. requiredCount:", requiredCount);

    if (accepted.length < requiredCount) {
      console.log("L5c. Pas assez de candidats, 400");
      return res.status(400).json({ message: `Au moins ${requiredCount} candidats acceptés sont requis.` });
    }

    console.log("L6. Avant ensureEquipeForAnnonce");
    const equipeId = await ensureEquipeForAnnonce(annonceId, annonce.titre);
    console.log("L6b. equipeId:", equipeId);

    console.log("L7. Avant UPDATE equipes -> complete");
    await query('UPDATE equipes SET statut = ? WHERE id_equipe = ?', ['complete', equipeId]);
    console.log("L7b. UPDATE equipes OK");

    let loopIndex = 0;
    for (const candidature of accepted) {
      loopIndex++;
      console.log(`L8.${loopIndex} Boucle candidature_membres pour candidature ${candidature.id_candidature}`);
      const existingMemberRows = await query(
        'SELECT id FROM candidature_membres WHERE id_candidature = ? LIMIT 1',
        [candidature.id_candidature]
      );
      const memberName = [candidature.prenom, candidature.nom].filter(Boolean).join(' ').trim() || `Membre ${candidature.id_utilisateur}`;
      const initiales = [candidature.prenom, candidature.nom].filter(Boolean).map((value) => String(value).charAt(0)).join('').slice(0, 2).toUpperCase() || 'MB';

      if (existingMemberRows.length) {
        console.log(`L8.${loopIndex}a UPDATE candidature_membres existant`);
        await query(
          `UPDATE candidature_membres
           SET nom = ?, initiales = ?, statut = ?, profession = ?, age = ?
           WHERE id_candidature = ?`,
          [memberName, initiales, 'accepte', null, null, candidature.id_candidature]
        );
      } else {
        console.log(`L8.${loopIndex}b INSERT candidature_membres nouveau`);
        await query(
          `INSERT INTO candidature_membres (id_candidature, nom, initiales, statut, profession, age)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [candidature.id_candidature, memberName, initiales, 'accepte', null, null]
        );
      }
      console.log(`L8.${loopIndex}c OK`);
    }

    console.log("L9. Avant DELETE membres_equipes");
    await query('DELETE FROM membres_equipes WHERE id_equipe = ?', [equipeId]);
    console.log("L9b. DELETE membres_equipes OK");

    loopIndex = 0;
    for (const candidature of accepted) {
      loopIndex++;
      console.log(`L10.${loopIndex} INSERT membres_equipes pour user ${candidature.id_utilisateur}`);
      await query(
        `INSERT INTO membres_equipes (id_equipe, id_utilisateur, statut)
         VALUES (?, ?, ?)`,
        [equipeId, candidature.id_utilisateur, 'accepted']
      );
      console.log(`L10.${loopIndex}b OK`);
    }

    console.log("L11. Envoi réponse finale launchColocation");
    return res.json({ message: 'Colocation lancée.', equipeId, membres: accepted });
  } catch (err) {
    console.error("❌ ERREUR launchColocation():", err);
    next(err);
  }
}

const DEFAULT_CONTRACT_TIERS = [
  { maxLoyer: 450000, prix: 27000 },
  { maxLoyer: 1350000, prix: 47000 },
  { maxLoyer: null, prix: 60000 },
];
const DEFAULT_EDL_PRIX = 10000;

async function getConfigValue(cle, fallback) {
  try {
    const rows = await query('SELECT valeur FROM configuration_backoffice WHERE cle = ? LIMIT 1', [cle]);
    if (!rows.length || rows[0].valeur == null) return fallback;
    const raw = rows[0].valeur;
    if (typeof raw === 'string') {
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    }
    return raw;
  } catch {
    return fallback;
  }
}

async function resolveContractPricing() {
  const tiers = await getConfigValue('CONTRACT_TIERS', DEFAULT_CONTRACT_TIERS);
  const edlPrix = Number(await getConfigValue('EDL_PRIX', DEFAULT_EDL_PRIX)) || DEFAULT_EDL_PRIX;
  const contratPrixFor = (loyerTotal) => {
    const list = Array.isArray(tiers) && tiers.length ? tiers : DEFAULT_CONTRACT_TIERS;
    for (const tier of list) {
      if (tier.maxLoyer == null || Number(loyerTotal) <= Number(tier.maxLoyer)) return Number(tier.prix) || 0;
    }
    return Number(list[list.length - 1].prix) || 0;
  };
  return { edlPrix, contratPrixFor };
}

// ==========================================================================
// MÉTHODE MODIFIÉE : PRISE EN COMPTE EXACTE DU BAIL INDIVIDUEL ET DE LA CLAUSE
// ==========================================================================
async function createContracts(req, res, next) {
  try {
    const annonceId = Number(req.params.id);
    const { 
      mode, 
      bailType, 
      type_bail: reqTypeBail, 
      solidarite, 
      clause_solidarite: reqSolidarite 
    } = req.body;

    if (!['contrat', 'edl', 'both'].includes(mode)) {
      return res.status(400).json({ message: 'Mode de contrat invalide.' });
    }

    const rows = await query(
      `SELECT a.id_annonce, a.id_utilisateur, a.titre, a.total_colocataires, a.type_bail, a.clause_solidarite
       FROM annonces a
       WHERE a.id_annonce = ? LIMIT 1`,
      [annonceId]
    );
    if (!rows.length) {
      return res.status(404).json({ message: 'Annonce introuvable.' });
    }

    const annonce = rows[0];
    const currentUserId = Number(req.user?.id ?? req.user?.id_utilisateur ?? req.user?.userId ?? req.user?.sub);
    const userRole = String(req.user?.role || req.user?.poste || '').toLowerCase();
    const canCreateContract = currentUserId === Number(annonce.id_utilisateur)
      || ['super_admin', 'superadmin', 'admin', 'moderator', 'moderateur'].includes(userRole);

    if (!canCreateContract) {
      return res.status(403).json({ message: 'Vous ne pouvez pas créer ce contrat.' });
    }

    // 1. Priorité aux valeurs envoyées par le Wizard Modal
    const rawBail = bailType || reqTypeBail || annonce.type_bail;
    const type_bail = ['individuel', 'collectif'].includes(rawBail) ? rawBail : 'collectif';

    const rawSolidarite = solidarite || reqSolidarite || annonce.clause_solidarite;
    const clause_solidarite = ['avec', 'sans'].includes(rawSolidarite) ? rawSolidarite : 'sans';

    // 2. Mise à jour de l'annonce
    await query(
      'UPDATE annonces SET type_bail = ?, clause_solidarite = ? WHERE id_annonce = ?',
      [type_bail, clause_solidarite, annonceId]
    ).catch(() => {});

    // 3. Récupération des colocataires acceptés
    const accepted = await query(
      `SELECT c.id_candidature, c.id_utilisateur, u.nom, u.prenom, u.email
       FROM candidatures c
       LEFT JOIN utilisateurs u ON u.id_utilisateur = c.id_utilisateur
       WHERE c.id_annonce = ? AND c.statut IN ('acceptee', 'signature', 'convention')
       ORDER BY c.date_creation ASC`,
      [annonceId]
    );

    const requiredCount = Number(annonce.total_colocataires) || 1;
    if (accepted.length < requiredCount && accepted.length === 0) {
      return res.status(400).json({ message: `Au moins un candidat accepté est requis.` });
    }

    const ownerRows = await query(
      'SELECT id_utilisateur, nom, prenom, email, telephone FROM utilisateurs WHERE id_utilisateur = ? LIMIT 1',
      [annonce.id_utilisateur]
    );

    const parties = [];
    if (ownerRows.length) {
      const owner = ownerRows[0];
      parties.push({
        id_utilisateur: owner.id_utilisateur,
        nom_complet: [owner.prenom, owner.nom].filter(Boolean).join(' ').trim() || `Propriétaire ${owner.id_utilisateur}`,
        role: 'proprietaire',
        cin: null,
        telephone: owner.telephone || null,
        email: owner.email || null,
        commentaire: 'Propriétaire du logement',
      });
    }

    for (const candidate of accepted) {
      parties.push({
        id_utilisateur: candidate.id_utilisateur,
        nom_complet: [candidate.prenom, candidate.nom].filter(Boolean).join(' ').trim() || `Locataire ${candidate.id_utilisateur}`,
        role: 'colocataire',
        cin: null,
        telephone: null,
        email: candidate.email || null,
        commentaire: 'Locataire accepté',
      });
    }

    // 4. Calcul tarifaire avec repli automatique (jamais 0)
    const sumOffers = async (likePrefix) => {
      const r = await query("SELECT COALESCE(SUM(prix), 0) AS total FROM services_ckoo WHERE cle_service LIKE ? AND est_actif = 1", [likePrefix]);
      return Number(r[0]?.total || 0);
    };
    const contratDb = await sumOffers('contrat%');
    const edlDb = await sumOffers('edl%');
    const contratMontant = contratDb > 0 ? contratDb : 27000;
    const edlMontant = edlDb > 0 ? edlDb : 10000;
    const priceFor = (type) => (type === 'edl' ? edlMontant : contratMontant);

    const levels = mode === 'both' ? ['contrat', 'edl'] : [mode];
    const ids = [];
    const createdContracts = [];

    for (const type of levels) {
      const montant = priceFor(type);
      const existingRows = await query(
        'SELECT id_contrat FROM contrats WHERE id_annonce = ? AND type = ? ORDER BY id_contrat LIMIT 1',
        [annonceId, type]
      );
      let id_contrat;
      if (existingRows.length) {
        id_contrat = Number(existingRows[0].id_contrat);
        await query(
          'UPDATE contrats SET type_bail = ?, clause_solidarite = ?, montant_total = ? WHERE id_contrat = ?',
          [type === 'contrat' ? type_bail : null, type === 'contrat' ? clause_solidarite : null, montant, id_contrat]
        );
        await query('DELETE FROM parties_contrats WHERE id_contrat = ?', [id_contrat]);
      } else {
        const reference = `CT-${Date.now().toString().slice(-8)}`;
        id_contrat = await insertAndGetId(
          'INSERT INTO contrats (reference, id_annonce, type, type_bail, clause_solidarite, statut, montant_total) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [
            reference,
            annonceId,
            type,
            type === 'contrat' ? type_bail : null,
            type === 'contrat' ? clause_solidarite : null,
            type === 'edl' ? 'a-planifier' : 'a-emettre',
            montant,
          ]
        );
      }
      ids.push(Number(id_contrat));

      for (const partie of parties) {
        await query(
          `INSERT INTO parties_contrats (id_contrat, id_utilisateur, nom_complet, role, cin, telephone, email, commentaire)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id_contrat,
            partie.id_utilisateur || null,
            partie.nom_complet || null,
            partie.role,
            partie.cin || null,
            partie.telephone || null,
            partie.email || null,
            partie.commentaire || null,
          ]
        );
      }

      const createdContractRows = await query('SELECT * FROM contrats WHERE id_contrat = ? LIMIT 1', [id_contrat]);
      const createdPartiesRows = await query('SELECT * FROM parties_contrats WHERE id_contrat = ? ORDER BY role, id', [id_contrat]);
      const createdContract = {
        ...createdContractRows[0],
        parties: createdPartiesRows,
      };
      createdContracts.push(createdContract);
    }

    return res.json({ message: 'Contrat(s) créé(s).', contratIds: ids, contracts: createdContracts });
  } catch (err) {
    next(err);
  }
}

const MOBILE_MONEY_MOYENS = ['MVOLA', 'Orange Money'];

async function submitContractPayment(req, res, next) {
  try {
    const contratId = Number(req.params.id);
    const { moyen_paiement, reference_operateur, montant } = req.body;

    if (!Number.isInteger(contratId) || contratId <= 0) {
      return res.status(400).json({ message: 'Contrat invalide.' });
    }
    if (!MOBILE_MONEY_MOYENS.includes(moyen_paiement)) {
      return res.status(400).json({ message: 'Moyen de paiement invalide (Orange Money ou MVOLA).' });
    }
    if (moyen_paiement === 'Orange Money') {
      return res.status(400).json({ message: 'Utilisez le paiement Orange Money sécurisé pour régler ce contrat.' });
    }
    if (!reference_operateur || String(reference_operateur).trim().length < 4) {
      return res.status(400).json({ message: 'Référence de paiement Mobile Money requise.' });
    }

    const rows = await query(
      `SELECT c.id_contrat, c.montant_total, c.type, c.statut, a.id_annonce, a.id_utilisateur AS owner_id, a.total_colocataires
       FROM contrats c
       JOIN annonces a ON a.id_annonce = c.id_annonce
       WHERE c.id_contrat = ? LIMIT 1`,
      [contratId]
    );
    if (!rows.length) {
      return res.status(404).json({ message: 'Contrat introuvable.' });
    }
    const contrat = rows[0];

    const currentUserId = Number(req.user?.id ?? req.user?.id_utilisateur ?? req.user?.userId ?? req.user?.sub);
    const userRole = String(req.user?.role || req.user?.poste || '').toLowerCase();
    const isStaff = ['super_admin', 'superadmin', 'admin', 'moderator', 'moderateur'].includes(userRole);

    const partyRows = await query(
      'SELECT id_utilisateur, role FROM parties_contrats WHERE id_contrat = ? AND id_utilisateur IS NOT NULL',
      [contratId]
    );
    const colocIds = partyRows
      .filter((p) => /coloc/i.test(p.role || ''))
      .map((p) => Number(p.id_utilisateur));
    const isColocataire = colocIds.includes(currentUserId);
    if (!isColocataire && currentUserId !== Number(contrat.owner_id) && !isStaff) {
      return res.status(403).json({ message: 'Seuls les colocataires du contrat peuvent régler leur part.' });
    }

    const already = await query(
      `SELECT id_paiement FROM paiements
        WHERE id_contrat = ? AND id_utilisateur = ? AND service_type = 'contrat'
          AND statut IN ('a-verifier','conforme','valide','en_attente') LIMIT 1`,
      [contratId, currentUserId]
    );
    if (already.length) {
      return res.status(409).json({ message: 'Vous avez déjà réglé votre part de ce contrat.' });
    }

    const nbColoc = Math.max(1, colocIds.length || Number(contrat.total_colocataires) || 1);
    const part = Math.ceil(Number(contrat.montant_total || 0) / nbColoc);

    const reference = `PAY-${Date.now().toString().slice(-8)}`;
    const id_paiement = await insertAndGetId(
      `INSERT INTO paiements
        (reference, id_utilisateur, id_contrat, id_annonce, montant_du, montant_recu, moyen_paiement, service_type, statut, date_paiement, reference_operateur)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'contrat', 'a-verifier', CURDATE(), ?)`,
      [reference, currentUserId, contratId, contrat.id_annonce, part, part, moyen_paiement, String(reference_operateur).trim()]
    );

    const paidRows = await query(
      "SELECT DISTINCT id_utilisateur FROM paiements WHERE id_contrat = ? AND service_type = 'contrat' AND statut IN ('conforme','valide')",
      [contratId]
    );
    const paidIds = new Set(paidRows.map((row) => Number(row.id_utilisateur)));
    const paidCount = colocIds.length
      ? colocIds.filter((id) => paidIds.has(id)).length
      : paidIds.size;
    const allPaid = colocIds.length
      ? colocIds.every((id) => paidIds.has(id))
      : paidCount >= nbColoc;

    return res.status(201).json({
      message: allPaid
        ? 'Paiement enregistré. Toutes les parts sont réglées : le contrat est validé.'
        : `Paiement enregistré (${paidCount}/${nbColoc} colocataires). Il sera vérifié par notre équipe.`,
      id_paiement: Number(id_paiement),
      reference,
      montant: part,
      statut: 'a-verifier',
      paidCount,
      total: nbColoc,
      allPaid,
    });
  } catch (err) {
    next(err);
  }
}

async function saveContractWizardStep(req, res, next) {
  try {
    const annonceId = Number(req.params.id);
    const {
      step,
      contractMode,
      bailType,
      type_bail: reqTypeBail,
      solidarite,
      clause_solidarite: reqSolidarite,
      moyenPaiement,
      payRef,
    } = req.body;

    if (!Number.isInteger(annonceId) || annonceId <= 0) {
      return res.status(400).json({ message: "Identifiant d'annonce invalide." });
    }

    const annonceRows = await query(
      `SELECT id_annonce, id_utilisateur, titre, total_colocataires, type_bail, clause_solidarite
       FROM annonces WHERE id_annonce = ? LIMIT 1`,
      [annonceId]
    );
    if (!annonceRows.length) {
      return res.status(404).json({ message: 'Annonce introuvable.' });
    }
    const annonce = annonceRows[0];
    const currentUserId = Number(req.user?.id ?? req.user?.id_utilisateur ?? req.user?.userId ?? req.user?.sub);

    const effectiveBail = bailType || reqTypeBail;
    const effectiveSolidarite = solidarite || reqSolidarite;

    if (effectiveBail || effectiveSolidarite) {
      const updates = [];
      const params = [];
      if (['individuel', 'collectif'].includes(effectiveBail)) {
        updates.push('type_bail = ?');
        params.push(effectiveBail);
      }
      if (['avec', 'sans'].includes(effectiveSolidarite)) {
        updates.push('clause_solidarite = ?');
        params.push(effectiveSolidarite);
      }
      if (updates.length > 0) {
        params.push(annonceId);
        await query(`UPDATE annonces SET ${updates.join(', ')} WHERE id_annonce = ?`, params);
      }
    }

    const acceptedCandidates = await query(
      `SELECT c.id_candidature, c.id_utilisateur, u.nom, u.prenom, u.email, u.telephone
       FROM candidatures c
       JOIN utilisateurs u ON u.id_utilisateur = c.id_utilisateur
       WHERE c.id_annonce = ? AND c.statut IN ('acceptee', 'signature', 'convention')
       ORDER BY c.date_creation ASC`,
      [annonceId]
    );

    const createdContracts = [];
    const mode = contractMode || 'contrat';
    const modesToCreate = mode === 'both' ? ['contrat', 'edl'] : [mode];

    const sumOffers = async (likePrefix) => {
      const r = await query(
        'SELECT COALESCE(SUM(prix), 0) AS total FROM services_ckoo WHERE cle_service LIKE ? AND est_actif = 1',
        [likePrefix]
      );
      return Number(r[0]?.total || 0);
    };

    const contratTotal = (await sumOffers('contrat%')) || 27000;
    const edlTotal = (await sumOffers('edl%')) || 10000;

    const finalBail = effectiveBail || annonce.type_bail || 'collectif';
    const finalSolidarite = effectiveSolidarite || annonce.clause_solidarite || 'sans';

    for (const type of modesToCreate) {
      const montant = type === 'edl' ? edlTotal : contratTotal;

      let contrat = (await query(
        'SELECT id_contrat, reference, statut, montant_total FROM contrats WHERE id_annonce = ? AND type = ? LIMIT 1',
        [annonceId, type]
      ))[0];

      let id_contrat;
      if (contrat) {
        id_contrat = contrat.id_contrat;
        await query(
          `UPDATE contrats 
           SET type_bail = ?, clause_solidarite = ?, montant_total = ?
           WHERE id_contrat = ?`,
          [
            type === 'contrat' ? finalBail : null,
            type === 'contrat' ? finalSolidarite : null,
            montant,
            id_contrat,
          ]
        );
      } else {
        const reference = `CT-${Date.now().toString().slice(-8)}`;
        id_contrat = await insertAndGetId(
          `INSERT INTO contrats (reference, id_annonce, type, type_bail, clause_solidarite, statut, montant_total)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            reference,
            annonceId,
            type,
            type === 'contrat' ? finalBail : null,
            type === 'contrat' ? finalSolidarite : null,
            type === 'edl' ? 'a-planifier' : 'a-emettre',
            montant,
          ]
        );
      }

      await query('DELETE FROM parties_contrats WHERE id_contrat = ?', [id_contrat]);

      const owner = (await query('SELECT id_utilisateur, nom, prenom, email, telephone FROM utilisateurs WHERE id_utilisateur = ? LIMIT 1', [annonce.id_utilisateur]))[0];
      if (owner) {
        await query(
          `INSERT INTO parties_contrats (id_contrat, id_utilisateur, nom_complet, role, telephone, email, commentaire)
           VALUES (?, ?, ?, 'proprietaire', ?, ?, 'Propriétaire bailleur')`,
          [id_contrat, owner.id_utilisateur, `${owner.prenom || ''} ${owner.nom || ''}`.trim(), owner.telephone || null, owner.email || null]
        );
      }

      for (const candidate of acceptedCandidates) {
        await query(
          `INSERT INTO parties_contrats (id_contrat, id_utilisateur, nom_complet, role, telephone, email, commentaire)
           VALUES (?, ?, ?, 'colocataire', ?, ?, 'Colocataire accepté')`,
          [id_contrat, candidate.id_utilisateur, `${candidate.prenom || ''} ${candidate.nom || ''}`.trim(), candidate.telephone || null, candidate.email || null]
        );
      }

      const freshContrat = (await query('SELECT * FROM contrats WHERE id_contrat = ? LIMIT 1', [id_contrat]))[0];
      createdContracts.push(freshContrat);
    }

    let paymentInfo = null;
    if (payRef && createdContracts.length > 0) {
      const primaryContract = createdContracts[0];
      const nbColocs = Math.max(1, acceptedCandidates.length || Number(annonce.total_colocataires) || 1);
      const myShare = Math.ceil(Number(primaryContract.montant_total || 0) / nbColocs);

      const existingPay = (await query(
        `SELECT id_paiement, reference FROM paiements
         WHERE id_contrat = ? AND id_utilisateur = ? AND service_type = 'contrat'
           AND statut IN ('a-verifier','conforme','valide','en_attente') LIMIT 1`,
        [primaryContract.id_contrat, currentUserId]
      ))[0];

      let payReference = existingPay?.reference;
      if (!existingPay) {
        payReference = `PAY-${Date.now().toString().slice(-8)}`;
        await insertAndGetId(
          `INSERT INTO paiements 
           (reference, id_utilisateur, id_contrat, id_annonce, montant_du, montant_recu, moyen_paiement, service_type, statut, date_paiement, reference_operateur)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'contrat', 'a-verifier', CURDATE(), ?)`,
          [
            payReference,
            currentUserId,
            primaryContract.id_contrat,
            annonceId,
            myShare,
            myShare,
            moyenPaiement || 'Orange Money',
            String(payRef).trim(),
          ]
        );
      }

      const paidCountRows = await query(
        `SELECT DISTINCT id_utilisateur FROM paiements
         WHERE id_contrat = ? AND service_type = 'contrat' AND statut IN ('conforme','valide')`,
        [primaryContract.id_contrat]
      );
      const verifiedPayerIds = new Set(paidCountRows.map((row) => Number(row.id_utilisateur)));
      const requiredPayerIds = acceptedCandidates.map((candidate) => Number(candidate.id_utilisateur));
      const paidCount = requiredPayerIds.length
        ? requiredPayerIds.filter((id) => verifiedPayerIds.has(id)).length
        : verifiedPayerIds.size;
      const allPaid = requiredPayerIds.length
        ? requiredPayerIds.every((id) => verifiedPayerIds.has(id))
        : paidCount >= nbColocs;

      paymentInfo = {
        reference: payReference,
        montant: myShare,
        paidCount,
        total: nbColocs,
        allPaid,
      };
    }

    return res.status(200).json({
      success: true,
      message: 'Étape enregistrée avec succès.',
      step: step || 'done',
      contracts: createdContracts,
      paymentInfo,
    });
  } catch (err) {
    next(err);
  }
}

async function checkUserApplied(req, res, next) {
  try {
    const { annonceId, userId } = req.query;
    if (!annonceId || !userId) {
      return res.status(400).json({ message: 'Les paramètres annonceId et userId sont requis.' });
    }
    const rows = await query(
      `SELECT COUNT(*) as count FROM candidatures c WHERE c.id_annonce = ? AND c.id_utilisateur = ?`,
      [annonceId, userId]
    );
    res.json({ hasApplied: rows[0].count > 0, count: rows[0].count });
  } catch (err) {
    next(err);
  }
}

async function listByAnnonce(req, res, next) {
  try {
    const { id } = req.params;
    const rows = await query(
      `SELECT c.id_candidature, c.id_utilisateur, c.id_annonce, c.message, c.statut, c.date_creation, c.date_modification,
             u.id_utilisateur as utilisateur_id, u.nom, u.prenom, u.email, u.telephone, u.profession, u.age, u.bio,
             u.date_naissance, u.profile_picture, v_act.nom_ville AS ville_actuelle, v_orig.nom_ville AS ville_origine,
             a.titre, a.quartier, a.id_annonce AS annonce_id, ch.prix_loyer
      FROM candidatures c
      LEFT JOIN utilisateurs u ON u.id_utilisateur = c.id_utilisateur
      LEFT JOIN villes v_act ON v_act.id_ville = u.ville_actuelle
      LEFT JOIN villes v_orig ON v_orig.id_ville = u.ville_origine
      LEFT JOIN annonces a ON a.id_annonce = c.id_annonce
      LEFT JOIN chambres ch ON ch.id_annonce = a.id_annonce
      WHERE c.id_annonce = ?
      ORDER BY c.date_creation DESC`,
      [id]
    );

    const ids = rows.map(row => row.id_candidature);
    let membresRows = [];
    if (ids.length) {
      membresRows = await query(
        `SELECT * FROM candidature_membres WHERE id_candidature IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
        ids
      );
    }

    const result = rows.map(row => {
      const membres = membresRows.filter(m => m.id_candidature === row.id_candidature);
      return {
        ...row,
        membres: membres.map(m => ({
          nom: m.nom,
          initiales: m.initiales,
          statut: m.statut,
          profession: m.profession,
          age: m.age
        }))
      };
    });

    res.json(result);
  } catch (err) {
    next(err);
  }
}

function fmtNumber(n) {
  return String(Number(n) || 0).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}
function frDate(value) {
  if (!value) return '—';
  try {
    return new Date(value).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
  } catch {
    return String(value);
  }
}
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function generateContractDocument(req, res, next) {
  try {
    await ensureContractContent();
    const contratId = Number(req.params.id);
    if (!Number.isInteger(contratId) || contratId <= 0) {
      return res.status(400).json({ message: 'Contrat invalide.' });
    }

    const rows = await query(
      `SELECT c.*, a.id_utilisateur AS owner_id, a.titre, a.type_propriete, a.surface_totale,
              a.adresse_exacte, a.quartier, v.nom_ville,
              ch.prix_loyer, ch.prix_charges, ch.montant_garantie, ch.date_disponibilite
       FROM contrats c
       JOIN annonces a ON a.id_annonce = c.id_annonce
       JOIN villes v ON v.id_ville = a.id_ville
       LEFT JOIN chambres ch ON ch.id_annonce = a.id_annonce
       WHERE c.id_contrat = ? LIMIT 1`,
      [contratId]
    );
    if (!rows.length) return res.status(404).json({ message: 'Contrat introuvable.' });
    const c = rows[0];

    const currentUserId = Number(req.user?.id ?? req.user?.id_utilisateur ?? req.user?.userId ?? req.user?.sub);
    const userRole = String(req.user?.role || req.user?.poste || '').toLowerCase();
    const isStaff = ['super_admin', 'superadmin', 'admin', 'moderator', 'moderateur'].includes(userRole);

    const parties = await query('SELECT id_utilisateur, nom_complet, role FROM parties_contrats WHERE id_contrat = ? ORDER BY role, id', [contratId]);
    const isParty = parties.some((p) => Number(p.id_utilisateur) === currentUserId);
    const canView = currentUserId === Number(c.owner_id) || isStaff || isParty;
    if (!canView) return res.status(403).json({ message: 'Accès refusé à ce document.' });
    const clauseRows = await query('SELECT titre, description FROM contrat_clauses WHERE est_actif = 1 ORDER BY ordre, id_clause');

    const owner = parties.find((p) => /proprio|propriet/i.test(p.role || ''));
    const colocs = parties.filter((p) => !/proprio|propriet/i.test(p.role || ''));
    const adresse = [c.adresse_exacte, c.quartier, c.nom_ville].filter(Boolean).join(', ') || c.nom_ville || '—';
    const solidPhrase = c.clause_solidarite === 'sans'
      ? "Sans clause de solidarité : chaque colocataire n'est responsable que de sa propre part."
      : "Avec clause de solidarité : en cas de défaut de l'un des colocataires, les autres sont redevables de l'ensemble du loyer.";

    const clausesHtml = clauseRows.length
      ? '<ul>' + clauseRows.map((cl) => `<li><b>${escapeHtml(cl.titre)}</b> — ${escapeHtml(cl.description || '')}</li>`).join('') + '</ul>'
      : '';
    const signaturesHtml = parties
      .map((p) => `<div class="sig"><div class="who">${escapeHtml(p.nom_complet || 'Partie')} <span class="role">(${escapeHtml(p.role || '')})</span></div><div class="line">Signature : ______________________</div></div>`)
      .join('');

    const vars = {
      reference: escapeHtml(c.reference || `#${contratId}`),
      ville: escapeHtml(c.nom_ville || ''),
      today: frDate(new Date()),
      proprietaire: escapeHtml(owner?.nom_complet || '—'),
      colocataires: escapeHtml(colocs.map((p) => p.nom_complet).filter(Boolean).join(', ') || '—'),
      adresse: escapeHtml(adresse),
      type_bien: escapeHtml([c.type_propriete, c.surface_totale ? `${c.surface_totale} m²` : null].filter(Boolean).join(' · ')),
      date_entree: frDate(c.date_disponibilite),
      type_bail: escapeHtml(c.type_bail === 'collectif' ? 'Bail collectif' : c.type_bail === 'individuel' ? 'Bail individuel' : '—'),
      solidarite_phrase: escapeHtml(solidPhrase),
      loyer: fmtNumber(c.prix_loyer),
      charges: fmtNumber(c.prix_charges),
      caution: fmtNumber(c.montant_garantie || c.prix_loyer),
      clauses_list: clausesHtml,
      signatures: signaturesHtml,
    };

    const templateKey = c.type === 'edl' ? 'CONTRACT_EDL_TEMPLATE' : 'CONTRACT_DOCUMENT_TEMPLATE';
    let template = await getConfigValue(templateKey, '');
    if (!template || typeof template !== 'string') {
      template = c.type === 'edl' ? '<h1>État des lieux</h1>{signatures}' : '<h1>Contrat de colocation</h1>{clauses_list}{signatures}';
    }

    const bodyHtml = template.replace(/\{(\w+)\}/g, (m, key) =>
      Object.prototype.hasOwnProperty.call(vars, key) ? vars[key] : m
    );

    const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8">
<title>${c.type === 'edl' ? 'État des lieux' : 'Contrat'} ${vars.reference}</title>
<style>
  @page { margin: 24mm; }
  body { font-family: Arial, sans-serif; color: #1a1a1a; max-width: 800px; margin: 24px auto; padding: 0 24px; line-height: 1.55; }
  h1 { font-size: 22px; text-align: center; margin: 0 0 4px; }
  .ref { text-align: center; color: #666; font-size: 12px; margin: 0 0 22px; }
  h2 { font-size: 15px; border-bottom: 2px solid #85cbd6; padding-bottom: 4px; margin: 22px 0 8px; }
  p { margin: 6px 0; font-size: 13.5px; }
  ul { margin: 6px 0; padding-left: 20px; font-size: 13.5px; }
  li { margin: 3px 0; }
  .sig { display: inline-block; width: 46%; margin: 18px 2% 0 0; vertical-align: top; }
  .sig .who { font-weight: bold; font-size: 13px; }
  .sig .role { font-weight: normal; color: #666; }
  .sig .line { margin-top: 26px; color: #444; font-size: 12.5px; }
  .print { text-align: center; margin: 26px 0; }
  .print button { background: #85cbd6; color: #063; border: none; border-radius: 8px; padding: 10px 18px; font-weight: bold; cursor: pointer; }
  @media print { .print { display: none; } }
</style></head>
<body>
${bodyHtml}
<div class="print"><button onclick="window.print()">Imprimer / Enregistrer en PDF</button></div>
</body></html>`;

    res.set('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  } catch (err) {
    next(err);
  }
}

async function myContractsForAnnonce(req, res, next) {
  try {
    const annonceId = Number(req.params.id);
    if (!Number.isInteger(annonceId) || annonceId <= 0) {
      return res.status(400).json({ message: 'Annonce invalide.' });
    }
    const arows = await query('SELECT id_utilisateur AS owner_id, total_colocataires FROM annonces WHERE id_annonce = ? LIMIT 1', [annonceId]);
    if (!arows.length) return res.status(404).json({ message: 'Annonce introuvable.' });
    const ownerId = Number(arows[0].owner_id);
    const currentUserId = Number(req.user?.id ?? req.user?.id_utilisateur ?? req.user?.userId ?? req.user?.sub);
    const userRole = String(req.user?.role || req.user?.poste || '').toLowerCase();
    const isStaff = ['super_admin', 'superadmin', 'admin', 'moderator', 'moderateur'].includes(userRole);

    const contrats = await query('SELECT id_contrat, reference, type, montant_total FROM contrats WHERE id_annonce = ? ORDER BY id_contrat', [annonceId]);
    const result = [];
    for (const c of contrats) {
      const parties = await query("SELECT id_utilisateur, role FROM parties_contrats WHERE id_contrat = ? AND id_utilisateur IS NOT NULL", [c.id_contrat]);
      const colocIds = parties.filter((p) => /coloc/i.test(p.role || '')).map((p) => Number(p.id_utilisateur));
      const isColoc = colocIds.includes(currentUserId);
      if (!isColoc && currentUserId !== ownerId && !isStaff) continue;
      const nb = Math.max(1, colocIds.length || Number(arows[0].total_colocataires) || 1);
      const part = Math.ceil(Number(c.montant_total || 0) / nb);
      const paidRows = await query("SELECT DISTINCT id_utilisateur FROM paiements WHERE id_contrat = ? AND service_type = 'contrat' AND statut IN ('conforme','valide')", [c.id_contrat]);
      const payerIds = new Set(paidRows.map((r) => Number(r.id_utilisateur)));
      const paidCount = colocIds.length
        ? colocIds.filter((id) => payerIds.has(id)).length
        : payerIds.size;
      result.push({
        id_contrat: c.id_contrat,
        reference: c.reference,
        type: c.type,
        montant_total: Number(c.montant_total || 0),
        ma_part: part,
        deja_paye: payerIds.has(currentUserId),
        paidCount,
        total: nb,
        peut_payer: isColoc,
      });
    }
    return res.json(result);
  } catch (err) {
    next(err);
  }
}

function formatDateFr(value) {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('fr-FR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

function buildOfficialColocationEmail({ status, candidate, annonce, retainedNames }) {
  const isRetained = status === 'retained';
  const candidateName = [candidate.prenom, candidate.nom].filter(Boolean).join(' ').trim()
    || candidate.email
    || 'Colocataire';
  const logementTitre = annonce.titre || `Annonce ${annonce.id_annonce}`;
  const moveInLabel = formatDateFr(annonce.date_disponibilite) || 'a confirmer';
  const locationLabel = [annonce.quartier, annonce.ville].filter(Boolean).join(', ');
  const details = [
    ['Logement', escapeHtml(logementTitre)],
    ['Emmenagement', escapeHtml(moveInLabel)],
    locationLabel ? ['Localisation', escapeHtml(locationLabel)] : null,
    isRetained && retainedNames.length ? ['Colocataires retenus', escapeHtml(retainedNames.join(', '))] : null,
  ].filter(Boolean);

  const accent = isRetained ? '#16a34a' : '#ef4444';
  const soft = isRetained ? '#dcfce7' : '#fee2e2';
  const title = isRetained
    ? `Felicitations, ${candidateName} !`
    : 'Ce ne sera pas cette fois';
  const message = isRetained
    ? `${candidateName}, ta candidature est retenue : tu fais partie de la colocation ${logementTitre}. Bienvenue !`
    : `${candidateName}, ta candidature n'a pas ete retenue pour ${logementTitre}. Une autre equipe est maintenant validee, mais tu peux continuer a chercher une colocation qui te correspond.`;

  const contenuHtml = `
    <div style="border:1px solid ${soft};background:${soft};border-radius:22px;padding:24px;text-align:center">
      <div style="display:inline-block;width:64px;height:64px;line-height:64px;border-radius:999px;background:${accent};color:#ffffff;font-size:28px;font-weight:bold;margin:0 auto 14px">
        ${isRetained ? 'OK' : 'i'}
      </div>
      <h1 style="margin:0;font-size:28px;line-height:1.1;color:${mail.BRAND.texte};font-family:Arial,Helvetica,sans-serif">${escapeHtml(title)}</h1>
      <p style="margin:14px auto 0;max-width:460px;color:${mail.BRAND.gris};font-size:14px;line-height:1.65">
        ${escapeHtml(message)}
      </p>
      <div style="margin-top:22px;border:1px solid ${mail.BRAND.bordure};background:#ffffff;border-radius:18px;padding:16px;text-align:left">
        ${mail.detailsTable(details)}
        ${isRetained
          ? `<p style="margin:12px 0 0;color:${mail.BRAND.gris};font-size:13px">Ta conversation de groupe reste ouverte pour t'organiser.</p>`
          : `<p style="margin:12px 0 0;color:${mail.BRAND.gris};font-size:13px">Reviens sur la carte pour trouver un logement qui te correspond encore mieux.</p>`}
      </div>
      ${mail.actionButton(isRetained ? 'Voir ma notification' : 'Voir les annonces', isRetained ? `/candidatures?annonceId=${annonce.id_annonce}` : '/annonces')}
    </div>
  `;

  return {
    subject: isRetained
      ? `Coloc'KOO - Ta candidature est retenue pour ${logementTitre}`
      : `Coloc'KOO - Candidature non retenue pour ${logementTitre}`,
    html: mail.wrapLayout(isRetained ? 'Colocataire valide' : 'Colocataire non retenu', contenuHtml),
    text: message,
  };
}

async function sendOfficialColocationEmails(annonceId, annonce) {
  const candidates = await query(
    `SELECT c.id_candidature, c.id_utilisateur, c.statut, u.nom, u.prenom, u.email
     FROM candidatures c
     JOIN utilisateurs u ON u.id_utilisateur = c.id_utilisateur
     WHERE c.id_annonce = ?
     ORDER BY c.date_creation ASC`,
    [annonceId]
  );
  if (!candidates.length) return { sent: 0, total: 0 };

  const retained = candidates.filter((candidate) => {
    const status = normalizeStatus(candidate.statut);
    return status === 'signature' || status === 'convention';
  });
  const retainedNames = retained
    .map((candidate) => [candidate.prenom, candidate.nom].filter(Boolean).join(' ').trim() || candidate.email)
    .filter(Boolean);

  let sent = 0;
  for (const candidate of candidates) {
    if (!candidate.email) continue;
    const normalized = normalizeStatus(candidate.statut);
    const status = normalized === 'signature' || normalized === 'convention' ? 'retained' : 'refused';
    const email = buildOfficialColocationEmail({ status, candidate, annonce, retainedNames });
    const ok = await mail.sendEmail(candidate.email, email.subject, email.html, email.text);
    if (ok) sent += 1;
  }

  return { sent, total: candidates.filter((candidate) => candidate.email).length };
}

async function lancerColocationOfficielle(req, res, next) {
  try {
    const annonceId = Number(req.params.id);
    if (!Number.isInteger(annonceId) || annonceId <= 0) {
      return res.status(400).json({ message: 'Annonce invalide.' });
    }
    const arows = await query(
      `SELECT a.id_annonce, a.id_utilisateur AS owner_id, a.statut, a.titre, a.quartier, v.nom_ville AS ville, ch.date_disponibilite
       FROM annonces a
       LEFT JOIN villes v ON v.id_ville = a.id_ville
       LEFT JOIN chambres ch ON ch.id_annonce = a.id_annonce
       WHERE a.id_annonce = ?
       LIMIT 1`,
      [annonceId]
    );
    if (!arows.length) return res.status(404).json({ message: 'Annonce introuvable.' });
    const ownerId = Number(arows[0].owner_id);
    const currentUserId = Number(req.user?.id ?? req.user?.id_utilisateur ?? req.user?.userId ?? req.user?.sub);
    const userRole = String(req.user?.role || req.user?.poste || '').toLowerCase();
    const isStaff = ['super_admin', 'superadmin', 'admin', 'moderator', 'moderateur'].includes(userRole);
    if (currentUserId !== ownerId && !isStaff) {
      return res.status(403).json({ message: 'Seul le déposant peut lancer officiellement la colocation.' });
    }
    if (arows[0].statut === 'terminee') {
      return res.status(409).json({ message: 'La colocation est déjà lancée officiellement.' });
    }

    const contrats = await query('SELECT id_contrat FROM contrats WHERE id_annonce = ?', [annonceId]);
    if (!contrats.length) {
      return res.status(400).json({ message: "Aucun contrat n'a encore été créé." });
    }
    for (const c of contrats) {
      const parties = await query("SELECT id_utilisateur, role FROM parties_contrats WHERE id_contrat = ? AND id_utilisateur IS NOT NULL", [c.id_contrat]);
      const colocIds = parties.filter((p) => /coloc/i.test(p.role || '')).map((p) => Number(p.id_utilisateur));
      const paid = await query("SELECT DISTINCT id_utilisateur FROM paiements WHERE id_contrat = ? AND service_type = 'contrat' AND statut IN ('conforme','valide')", [c.id_contrat]);
      const payerIds = paid.map((r) => Number(r.id_utilisateur));
      if (!colocIds.every((id) => payerIds.includes(id))) {
        return res.status(400).json({ message: "Tous les paiements des colocataires doivent être vérifiés avant de lancer officiellement la colocation." });
      }
    }

    const documentEmails = [];
    for (const contrat of contrats) {
      try {
        const result = await sendContractDocuments(contrat.id_contrat);
        documentEmails.push(result);
        if (result.failures.length) {
          return res.status(502).json({
            message: `Envoi partiel des documents : ${result.sent}/${result.total} e-mail(s) envoyé(s).`,
            failures: result.failures,
          });
        }
      } catch (deliveryError) {
        return res.status(deliveryError.status || 500).json({
          message: `Impossible d’envoyer le document du contrat #${contrat.id_contrat} : ${deliveryError.message}`,
        });
      }
    }

    await query("UPDATE annonces SET statut = 'terminee', date_modification = NOW() WHERE id_annonce = ?", [annonceId]);
    let emailResult = { sent: 0, total: 0 };
    try {
      emailResult = await sendOfficialColocationEmails(annonceId, arows[0]);
    } catch (mailErr) {
      console.error('[candidatures] Emails lancement officiel:', mailErr.message);
    }
    return res.json({
      message: 'Colocation lancée officiellement ! L\'annonce est clôturée et les PDF protégés ont été envoyés aux parties.',
      statut: 'terminee',
      emails: emailResult,
      documentEmails,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listMine,
  listAll,
  listProfilsParVille,
  listByAnnonce,
  checkUserApplied,
  create,
  updateMine,
  updateStatus,
  remove,
  decide,
  launchColocation,
  createContracts,
  submitContractPayment,
  saveContractWizardStep,
  generateContractDocument,
  myContractsForAnnonce,
  lancerColocationOfficielle,
};