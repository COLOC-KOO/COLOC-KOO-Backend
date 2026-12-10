const test = require('node:test');
const assert = require('node:assert/strict');
const { validateData } = require('../src/Controllers/documents.controller');
const { parseTextRows } = require('../src/Services/contrats-immo-data.service');

function validContract(profile, levels) {
  return {
    adresse: '10 rue du Test',
    code_postal: '101',
    ville: 'Antananarivo',
    type_bien: 'Appartement',
    telephone_demandeur: '0341234567',
    email_demandeur: 'demandeur@example.com',
    nom_autre_partie: 'Partie test',
    prenom_autre_partie: 'Prénom test',
    cin_autre_partie: '123456789012',
    telephone_autre_partie: '0341234568',
    email_autre_partie: 'partie@example.com',
    date_entree: '2026-12-01',
    loyer: '500000',
    nombre_colocataires: '1',
    choix_colocataires: 'gestionnaire_seul',
    solidarite: 'Individuelle',
    meuble: 'non',
    duree_bail: '1 an',
    mois_depot: '1',
    periodicite_revision: '1',
    niveaux_texte: levels,
    espace_privatif_description: 'Une chambre',
    observations: 'Aucune',
    charges_avec: 'non',
    modes_reglement: 'Virement',
    taux_revision: '5',
    preavis_bailleur: '3',
    jour_paiement: '5',
    salle_bain_privee: 'non',
    date_naissance_autre_partie: '1990-01-01',
    ville_naissance_autre_partie: 'Antananarivo',
    pays_naissance_autre_partie: 'Madagascar',
    inclure_charte: 'non',
    inclure_attestation_logement: 'non',
    ...(profile !== 'professionnel' ? {
      nom_demandeur: 'Demandeur test',
      prenom_demandeur: 'Prénom test',
      cin_demandeur: '123456789014',
      date_naissance_demandeur: '1990-02-01',
      ville_naissance_demandeur: 'Antananarivo',
      pays_naissance_demandeur: 'Madagascar',
    } : {}),
    ...(profile === 'locataire' ? {
      bail_principal_proprietaire: 'Bailleur test',
      bail_principal_date_effet: '2025-01-01',
      bail_principal_duree: '3 ans',
      bail_principal_date_fin: '2028-01-01',
      bail_principal_article: 'Article 4',
      autorisation_signee: 'oui',
      revision_date_anniversaire: '2026-01-01',
    } : {}),
    ...(profile === 'proprietaire' ? {
      personne_morale: 'non',
      statut_proprietaire: 'proprietaire',
    } : {}),
    ...(profile === 'professionnel' ? {
      nom_entreprise: 'Entreprise test',
      representant: 'Représentant test',
      statut_proprietaire: 'proprietaire',
      nom_proprietaire: 'Propriétaire test',
      adresse_proprietaire: '11 rue du Test',
      cin_proprietaire: '123456789013',
      nif: 'NIF-123',
      forme_juridique: 'SARL',
      rcs: 'RCS-123',
      stat: 'STAT-123',
      adresse_entreprise: '12 rue du Test',
      representant_qualite: 'Gérant',
      date_mandat: '2026-11-01',
      pouvoir_signature: 'oui',
    } : {}),
  };
}

test('les trois contrats acceptent les niveaux correctement formatés et identifient les niveaux invalides', () => {
  const contracts = [
    { profile: 'locataire', template: 'contrat_intercolocs' },
    { profile: 'proprietaire', template: 'contrat_propriocolocs' },
    { profile: 'professionnel', template: 'contrat_mandacolocs' },
  ];

  for (const { profile, template } of contracts) {
    const valid = validateData('contrat', profile, validContract(profile, '\nRDC : salon, cuisine\n\nR+1 : chambres\n'), template);
    assert.deepEqual(valid, [], `${template} doit accepter un questionnaire complet avec des niveaux valides`);

    const invalid = validateData('contrat', profile, validContract(profile, 'RDC salon et cuisine'), template);
    assert.deepEqual(invalid, ['niveaux_texte'], `${template} doit signaler uniquement le format invalide des niveaux`);
  }
});

test('la génération des contrats extrait le libellé et la description avec les deux séparateurs', () => {
  const rows = parseTextRows('RDC : salon, cuisine\nR+1 | chambres', ['niveau_libelle', 'niveau_description'], true);
  assert.deepEqual(rows, [
    { niveau_libelle: 'RDC', niveau_description: 'salon, cuisine' },
    { niveau_libelle: 'R+1', niveau_description: 'chambres' },
  ]);
});
