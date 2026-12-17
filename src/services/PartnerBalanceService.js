// src/services/PartnerBalanceService.js — VERSION ENRICHIE
// ✅ Suppression logique avec impact card superviseur conditionnel
// ✅ Modification de montant avec recompute snapshot
// ✅ Filtrage historique par type et plage de dates
// ✅ Commentaire optionnel dans l'historique partenaire
// ✅ Transfert entre partenaires (suppression/modification sur les 2 côtés)
// ✅ Transfert autorisé même sans solde suffisant → solde négatif ("X te doit"),
//    avec confirmation obligatoire (CONFIRMATION_REQUISE)
// ✅ Les transactions supprimées restent visibles dans l'historique (hors calcul du solde)

import crypto from 'crypto';
import prisma from '../config/database.js';

class PartnerBalanceService {

  convertFromInt(value) {
    return Number(value) / 100;
  }

  convertToInt(value) {
    return Math.round(parseFloat(value) * 100);
  }

  // ─────────────────────────────────────────────────────────────────
  // FILTRE DE BASE : exclut les supprimées (utilisé pour les SOLDES)
  // ─────────────────────────────────────────────────────────────────
  getActiveTransactionFilter(partenaireId) {
    return {
      partenaireId,
      type: { in: ['DEPOT', 'RETRAIT'] },
      NOT: { description: { startsWith: '[SUPPRIMÉ]' } }
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // HELPERS TRANSFERT
  // ─────────────────────────────────────────────────────────────────

  // Lit tout le metadata d'un transfert (JSON en string)
  parseTransferMeta(metadata) {
    if (!metadata) return null;
    try {
      return JSON.parse(metadata) ?? null;
    } catch {
      return null;
    }
  }

  parseTransferId(metadata) {
    return this.parseTransferMeta(metadata)?.transferId ?? null;
  }

  // Solde d'un partenaire en centimes (dépôts - retraits, hors supprimées)
  async getSoldeInt(partenaireId, client = prisma) {
    const rows = await client.transaction.groupBy({
      by: ['type'],
      where: this.getActiveTransactionFilter(partenaireId),
      _sum: { montant: true },
    });
    const depots   = Number(rows.find(r => r.type === 'DEPOT')?._sum.montant   ?? 0);
    const retraits = Number(rows.find(r => r.type === 'RETRAIT')?._sum.montant ?? 0);
    return depots - retraits;
  }

  // "20 000 F"
  formatF(int) {
    return `${this.convertFromInt(int).toLocaleString('fr-FR')} F`;
  }

  // Opération possible mais qui rend un partenaire débiteur → confirmation requise
  buildConfirmationError(message, details = {}) {
    const err = new Error(message);
    err.code = 'CONFIRMATION_REQUISE';
    err.details = details;
    return err;
  }

  // "Alpha a 50 000 F de solde" / "Alpha est à 0 F" / "Alpha te doit déjà 5 000 F"
  describeSolde(nom, soldeInt) {
    if (soldeInt > 0)   return `${nom} a ${this.formatF(soldeInt)} de solde`;
    if (soldeInt === 0) return `${nom} est à 0 F`;
    return `${nom} te doit déjà ${this.formatF(-soldeInt)}`;
  }

  async getPartnerNames(ids) {
    const users = await prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, nomComplet: true },
    });
    return Object.fromEntries(users.map(u => [u.id, u.nomComplet]));
  }

  // Retourne { retrait, depot } : les deux lignes liées d'un transfert
  async findTransferPair(transferId, client = prisma) {
    const rows = await client.transaction.findMany({
      where: {
        metadata: { contains: transferId },
        type: { in: ['DEPOT', 'RETRAIT'] },
      },
      select: {
        id:            true,
        type:          true,
        montant:       true,
        description:   true,
        partenaireId:  true,
        partenaireNom: true,
        createdAt:     true,
      },
    });
    const retrait = rows.find(r => r.type === 'RETRAIT');
    const depot   = rows.find(r => r.type === 'DEPOT');
    if (!retrait || !depot) throw new Error('Transfert incomplet ou introuvable');
    return { retrait, depot };
  }

  // ─────────────────────────────────────────────────────────────────
  // SUPPRESSION LOGIQUE D'UNE TRANSACTION
  //
  // Scénario 1 — Transaction via superviseur (destinataireId présent) :
  //   → Marquée [SUPPRIMÉ] + snapshot recomputed → card superviseur mise à jour
  //
  // Scénario 2 — Transaction admin directe (pas de destinataireId) :
  //   → Marquée [SUPPRIMÉ] dans l'historique partenaire uniquement
  //   → Aucun impact sur aucune card superviseur
  //
  // Scénario 3 — Transaction faisant partie d'un transfert entre partenaires :
  //   → Les DEUX côtés (retrait source + dépôt destinataire) sont supprimés
  //   → options.confirmerDecouvert requis si le destinataire passe en négatif
  // ─────────────────────────────────────────────────────────────────
  async deleteTransaction(transactionId, requesterId, options = {}) {
    const transaction = await prisma.transaction.findUnique({
      where: { id: transactionId },
      select: {
        id:            true,
        type:          true,
        montant:       true,
        description:   true,
        destinataireId: true,
        envoyeurId:    true,
        partenaireId:  true,
        partenaireNom: true,
        archived:      true,
        archivedAt:    true,
        createdAt:     true,
        metadata:      true,
      }
    });

    if (!transaction) throw new Error('Transaction introuvable');

    if (transaction.description?.startsWith('[SUPPRIMÉ]')) {
      throw new Error('Cette transaction est déjà supprimée');
    }

    // Vérification des droits
    const requester = await prisma.user.findUnique({
      where: { id: requesterId },
      select: { id: true, role: true, nomComplet: true }
    });
    if (!requester) throw new Error('Utilisateur introuvable');

    const isAdmin      = requester.role === 'ADMIN';
    const isSupervisor = requester.role === 'SUPERVISEUR';

    if (isSupervisor && transaction.destinataireId !== requesterId) {
      throw new Error('Vous ne pouvez supprimer que vos propres transactions');
    }
    if (!isAdmin && !isSupervisor) {
      throw new Error('Permission refusée');
    }

    // Si la transaction fait partie d'un transfert → on supprime les deux côtés
    const transferId = this.parseTransferId(transaction.metadata);
    if (transferId) {
      return this.deleteTransfer(transferId, requester, !!options.confirmerDecouvert);
    }

    // Suppression logique — on préserve archived/archivedAt pour les snapshots
    const originalDescription = transaction.description ?? '';
    const newDescription =
      `[SUPPRIMÉ] ${originalDescription} — supprimé par ${requester.nomComplet}`.trim();

    await prisma.transaction.update({
      where: { id: transactionId },
      data: {
        description: newDescription,
        archived:    transaction.archived   ?? false,
        archivedAt:  transaction.archivedAt ?? null,
      }
    });

    // Impact card superviseur ?
    // Seulement si un superviseur est lié ET que c'est une tx partenaire
    const affectsCard = !!transaction.destinataireId &&
                        ['DEPOT', 'RETRAIT'].includes(transaction.type);

    if (affectsCard) {
      const dateStr = new Date(transaction.createdAt).toISOString().split('T')[0];
      setImmediate(async () => {
        try {
          const { default: TransactionService } = await import('./TransactionService.js');
          await TransactionService.recomputeAndSaveSnapshot(
            transaction.destinataireId,
            dateStr
          );
          console.log(`✅ [DELETE TX] Snapshot recomputed pour ${dateStr}`);
        } catch (e) {
          console.error('⚠️ [DELETE TX] Erreur recompute snapshot (non bloquant):', e);
        }
      });
    }

    return {
      success: true,
      transactionId,
      affectsCard,
      superviseurId: transaction.destinataireId ?? null,
      message: affectsCard
        ? 'Transaction supprimée — la card superviseur est mise à jour automatiquement'
        : 'Transaction supprimée — aucun impact sur les cards superviseurs (transaction directe admin)',
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // MODIFICATION DU MONTANT D'UNE TRANSACTION
  //
  // - Recalcule le solde partenaire
  // - Si superviseur impliqué → recompute snapshot → card mise à jour
  // - Si admin direct → impact historique partenaire uniquement
  // - Si transfert entre partenaires → modifie les DEUX côtés
  //   (options.confirmerDecouvert requis si quelqu'un passe en négatif)
  // ─────────────────────────────────────────────────────────────────
  async updateTransactionMontant(transactionId, newMontant, requesterId, options = {}) {
    const transaction = await prisma.transaction.findUnique({
      where: { id: transactionId },
      select: {
        id:             true,
        type:           true,
        montant:        true,
        description:    true,
        destinataireId: true,
        partenaireId:   true,
        partenaireNom:  true,
        archived:       true,
        archivedAt:     true,
        createdAt:      true,
        metadata:       true,
      }
    });

    if (!transaction) throw new Error('Transaction introuvable');
    if (transaction.description?.startsWith('[SUPPRIMÉ]')) {
      throw new Error('Impossible de modifier une transaction supprimée');
    }
    if (!['DEPOT', 'RETRAIT'].includes(transaction.type)) {
      throw new Error('Seules les transactions dépôt/retrait sont modifiables');
    }

    const requester = await prisma.user.findUnique({
      where: { id: requesterId },
      select: { id: true, role: true, nomComplet: true }
    });
    if (!requester) throw new Error('Utilisateur introuvable');

    const isAdmin      = requester.role === 'ADMIN';
    const isSupervisor = requester.role === 'SUPERVISEUR';

    if (isSupervisor && transaction.destinataireId !== requesterId) {
      throw new Error('Vous ne pouvez modifier que vos propres transactions');
    }
    if (!isAdmin && !isSupervisor) {
      throw new Error('Permission refusée');
    }

    // Si la transaction fait partie d'un transfert → on modifie les deux côtés
    const transferId = this.parseTransferId(transaction.metadata);
    if (transferId) {
      return this.updateTransfer(transferId, newMontant, requester, !!options.confirmerDecouvert);
    }

    const newMontantFloat = parseFloat(newMontant);
    if (isNaN(newMontantFloat) || newMontantFloat <= 0) {
      throw new Error('Montant invalide — doit être un nombre positif');
    }

    const newMontantInt = this.convertToInt(newMontantFloat);
    const oldMontantInt = Number(transaction.montant);

    if (newMontantInt === oldMontantInt) {
      throw new Error('Le nouveau montant est identique à l\'ancien');
    }

    // Mise à jour + trace d'audit dans une transaction atomique
    await prisma.$transaction(async (tx) => {
      await tx.transaction.update({
        where: { id: transactionId },
        data: {
          montant:    newMontantInt,
          archived:   transaction.archived   ?? false,
          archivedAt: transaction.archivedAt ?? null,
        }
      });

      // Trace d'audit
      await tx.transaction.create({
        data: {
          montant:        newMontantInt,
          type:           'AUDIT_MODIFICATION',
          description:    `Modification montant tx ${transactionId} — ` +
                          `Ancien: ${this.convertFromInt(oldMontantInt)} F, ` +
                          `Nouveau: ${newMontantFloat} F — par ${requester.nomComplet}`,
          envoyeurId:     requesterId,
          destinataireId: transaction.destinataireId ?? undefined,
        }
      });
    });

    // Recompute snapshot si superviseur impliqué
    const affectsCard = !!transaction.destinataireId &&
                        ['DEPOT', 'RETRAIT'].includes(transaction.type);

    if (affectsCard) {
      const dateStr = new Date(transaction.createdAt).toISOString().split('T')[0];
      setImmediate(async () => {
        try {
          const { default: TransactionService } = await import('./TransactionService.js');
          await TransactionService.recomputeAndSaveSnapshot(
            transaction.destinataireId,
            dateStr
          );
          console.log(`✅ [UPDATE TX] Snapshot recomputed pour ${dateStr}`);
        } catch (e) {
          console.error('⚠️ [UPDATE TX] Erreur recompute snapshot (non bloquant):', e);
        }
      });
    }

    return {
      success: true,
      transactionId,
      ancienMontant: this.convertFromInt(oldMontantInt),
      nouveauMontant: newMontantFloat,
      affectsCard,
      message: affectsCard
        ? 'Montant modifié — la card superviseur est mise à jour automatiquement'
        : 'Montant modifié — aucun impact sur les cards superviseurs (transaction directe admin)',
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // TRANSACTION DIRECTE ADMIN → PARTENAIRE
  // + commentaire optionnel visible dans l'historique partenaire
  // ─────────────────────────────────────────────────────────────────
  async createAdminDirectTransaction(adminId, partenaireId, type, montant, commentaire = null) {
    const partner = await prisma.user.findUnique({
      where: { id: partenaireId, role: 'PARTENAIRE' },
      select: { id: true, nomComplet: true, status: true }
    });
    if (!partner) throw new Error('Partenaire introuvable');
    if (partner.status !== 'ACTIVE') throw new Error('Partenaire suspendu');

    const admin = await prisma.user.findUnique({
      where: { id: adminId, role: 'ADMIN' },
      select: { id: true, nomComplet: true }
    });
    if (!admin) throw new Error('Admin introuvable');

    const montantFloat = parseFloat(montant);
    if (isNaN(montantFloat) || montantFloat <= 0) throw new Error('Montant invalide');

    const montantInt = this.convertToInt(montantFloat);
    const typeUpper  = type === 'depot' ? 'DEPOT' : 'RETRAIT';

    // Description de base
    let description = typeUpper === 'DEPOT'
      ? `Dépôt direct admin — ${admin.nomComplet}`
      : `Retrait direct admin — ${admin.nomComplet}`;

    // Commentaire optionnel — stocké dans la description avec séparateur clair
    const commentaireTrimmed = commentaire?.trim() ?? null;
    if (commentaireTrimmed && commentaireTrimmed.length > 0) {
      description += ` | ${commentaireTrimmed}`;
    }

    const transaction = await prisma.transaction.create({
      data: {
        montant:     montantInt,
        type:        typeUpper,
        description,
        envoyeurId:  adminId,
        partenaireId,
        // PAS de destinataireId → invisible pour tous les superviseurs
      },
      select: {
        id: true, type: true, montant: true,
        description: true, createdAt: true
      }
    });

    return {
      id:          transaction.id,
      type:        transaction.type,
      montant:     this.convertFromInt(transaction.montant),
      description: transaction.description,
      commentaire: commentaireTrimmed,
      createdAt:   transaction.createdAt,
      partenaire:  partner.nomComplet,
      admin:       admin.nomComplet,
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // TRANSFERT ENTRE PARTENAIRES (admin uniquement)
  //
  // Alpha → Aicha, 20k :
  //   → RETRAIT 20k chez Alpha
  //   → DEPOT   20k chez Aicha
  //
  // - Autorisé même si le solde de la source est insuffisant ou à 0 :
  //   le solde passe alors en négatif ("la source te doit X")
  // - Dans ce cas, une confirmation explicite est OBLIGATOIRE
  //   (confirmerDecouvert = true), sinon erreur CONFIRMATION_REQUISE (409)
  // - Les deux lignes sont créées de façon atomique, liées par un transferId
  // - Aucun impact sur les cards superviseurs
  // ─────────────────────────────────────────────────────────────────
  async createPartnerTransfer(adminId, sourceId, destId, montant, commentaire = null, confirmerDecouvert = false) {
    if (sourceId === destId) {
      throw new Error('Le partenaire source et le destinataire doivent être différents');
    }

    const admin = await prisma.user.findUnique({
      where: { id: adminId, role: 'ADMIN' },
      select: { id: true, nomComplet: true },
    });
    if (!admin) throw new Error('Admin introuvable');

    const [source, dest] = await Promise.all([
      prisma.user.findUnique({
        where: { id: sourceId, role: 'PARTENAIRE' },
        select: { id: true, nomComplet: true, status: true },
      }),
      prisma.user.findUnique({
        where: { id: destId, role: 'PARTENAIRE' },
        select: { id: true, nomComplet: true, status: true },
      }),
    ]);
    if (!source) throw new Error('Partenaire source introuvable');
    if (!dest)   throw new Error('Partenaire destinataire introuvable');
    if (source.status !== 'ACTIVE') throw new Error('Le partenaire source est suspendu');
    if (dest.status   !== 'ACTIVE') throw new Error('Le partenaire destinataire est suspendu');

    const montantFloat = parseFloat(montant);
    if (isNaN(montantFloat) || montantFloat <= 0) throw new Error('Montant invalide');
    const montantInt = this.convertToInt(montantFloat);

    const commentaireTrimmed = commentaire?.trim() || null;
    const suffix     = commentaireTrimmed ? ` | ${commentaireTrimmed}` : '';
    const transferId = crypto.randomUUID();
    const metadata   = JSON.stringify({
      transferId,
      sourceId,  sourceNom: source.nomComplet,
      destId,    destNom:   dest.nomComplet,
      adminNom:  admin.nomComplet,
    });

    const result = await prisma.$transaction(async (tx) => {
      // Solde relu DANS la transaction (pas de valeur périmée)
      const soldeSource = await this.getSoldeInt(sourceId, tx);
      const soldeApres  = soldeSource - montantInt;
      const decouvert   = soldeApres < 0;

      if (decouvert && !confirmerDecouvert) {
        throw this.buildConfirmationError(
          `Attention : ${this.describeSolde(source.nomComplet, soldeSource)}. ` +
          `Après ce transfert de ${this.formatF(montantInt)}, ${source.nomComplet} te devra ` +
          `${this.formatF(-soldeApres)}. Confirmez pour continuer.`,
          {
            sourceNom: source.nomComplet,
            soldeSource: this.convertFromInt(soldeSource),
            soldeSourceApres: this.convertFromInt(soldeApres),
          }
        );
      }

      const retrait = await tx.transaction.create({
        data: {
          montant:      montantInt,
          type:         'RETRAIT',
          metadata,
          description:  `Transfert vers ${dest.nomComplet} — admin ${admin.nomComplet}${suffix}`,
          envoyeurId:   adminId,
          partenaireId: sourceId,
        },
        select: { id: true, createdAt: true },
      });

      const depot = await tx.transaction.create({
        data: {
          montant:      montantInt,
          type:         'DEPOT',
          metadata,
          description:  `Transfert reçu de ${source.nomComplet} — admin ${admin.nomComplet}${suffix}`,
          envoyeurId:   adminId,
          partenaireId: destId,
        },
        select: { id: true, createdAt: true },
      });

      return { retrait, depot, soldeApres, decouvert };
    });

    const base = `${this.formatF(montantInt)} transférés de ${source.nomComplet} vers ${dest.nomComplet}`;

    return {
      success: true,
      transferId,
      montant: montantFloat,
      source:       { id: source.id, nomComplet: source.nomComplet, transactionId: result.retrait.id },
      destinataire: { id: dest.id,   nomComplet: dest.nomComplet,   transactionId: result.depot.id },
      commentaire: commentaireTrimmed,
      createdAt: result.retrait.createdAt,
      decouvert: result.decouvert,
      soldeSourceApres: this.convertFromInt(result.soldeApres),
      message: result.decouvert
        ? `${base} — ${source.nomComplet} te doit maintenant ${this.formatF(-result.soldeApres)}`
        : base,
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // SUPPRESSION D'UN TRANSFERT (les deux côtés)
  // - La source récupère l'argent, le destinataire le perd
  // - Si le destinataire passe en négatif → confirmation requise
  // - Les deux lignes restent visibles dans l'historique (marquées supprimées)
  // ─────────────────────────────────────────────────────────────────
  async deleteTransfer(transferId, requester, confirmerDecouvert = false) {
    const { retrait, depot } = await this.findTransferPair(transferId);

    if (retrait.description?.startsWith('[SUPPRIMÉ]') ||
        depot.description?.startsWith('[SUPPRIMÉ]')) {
      throw new Error('Ce transfert est déjà supprimé');
    }

    const soldeDest      = await this.getSoldeInt(depot.partenaireId);
    const soldeDestApres = soldeDest - Number(depot.montant);

    if (soldeDestApres < 0 && !confirmerDecouvert) {
      const noms    = await this.getPartnerNames([depot.partenaireId, retrait.partenaireId]);
      const destNom = noms[depot.partenaireId]   ?? 'Le destinataire';
      const srcNom  = noms[retrait.partenaireId] ?? 'la source';
      throw this.buildConfirmationError(
        `Attention : ${this.describeSolde(destNom, soldeDest)}. ` +
        `Annuler ce transfert de ${this.formatF(depot.montant)} rend l'argent à ${srcNom} ` +
        `et ${destNom} te devra alors ${this.formatF(-soldeDestApres)}. Confirmez pour continuer.`,
        {
          destNom,
          soldeDest: this.convertFromInt(soldeDest),
          soldeDestApres: this.convertFromInt(soldeDestApres),
        }
      );
    }

    const suffix = ` — supprimé par ${requester.nomComplet}`;
    await prisma.$transaction([
      prisma.transaction.update({
        where: { id: retrait.id },
        data: { description: `[SUPPRIMÉ] ${retrait.description ?? ''}${suffix}`.trim() },
      }),
      prisma.transaction.update({
        where: { id: depot.id },
        data: { description: `[SUPPRIMÉ] ${depot.description ?? ''}${suffix}`.trim() },
      }),
    ]);

    return {
      success: true,
      transferId,
      affectsCard: false,
      message: 'Transfert supprimé des deux côtés (source et destinataire)',
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // MODIFICATION DU MONTANT D'UN TRANSFERT (les deux côtés)
  // Si quelqu'un passe en négatif → confirmation requise
  // ─────────────────────────────────────────────────────────────────
  async updateTransfer(transferId, newMontant, requester, confirmerDecouvert = false) {
    const { retrait, depot } = await this.findTransferPair(transferId);

    if (retrait.description?.startsWith('[SUPPRIMÉ]') ||
        depot.description?.startsWith('[SUPPRIMÉ]')) {
      throw new Error('Impossible de modifier un transfert supprimé');
    }

    const newFloat = parseFloat(newMontant);
    if (isNaN(newFloat) || newFloat <= 0) {
      throw new Error('Montant invalide — doit être un nombre positif');
    }
    const newInt = this.convertToInt(newFloat);
    const oldInt = Number(retrait.montant);
    if (newInt === oldInt) {
      throw new Error('Le nouveau montant est identique à l\'ancien');
    }

    const delta = newInt - oldInt;
    const noms  = await this.getPartnerNames([retrait.partenaireId, depot.partenaireId]);

    if (delta > 0) {
      // Augmentation : la source envoie plus
      const soldeSource = await this.getSoldeInt(retrait.partenaireId);
      const soldeApres  = soldeSource - delta;
      if (soldeApres < 0 && !confirmerDecouvert) {
        const nom = noms[retrait.partenaireId] ?? 'La source';
        throw this.buildConfirmationError(
          `Attention : ${this.describeSolde(nom, soldeSource)}. ` +
          `Augmenter ce transfert de ${this.formatF(delta)} fera que ${nom} te devra ` +
          `${this.formatF(-soldeApres)}. Confirmez pour continuer.`
        );
      }
    } else {
      // Diminution : le destinataire rend la différence
      const soldeDest  = await this.getSoldeInt(depot.partenaireId);
      const soldeApres = soldeDest + delta; // delta est négatif
      if (soldeApres < 0 && !confirmerDecouvert) {
        const nom = noms[depot.partenaireId] ?? 'Le destinataire';
        throw this.buildConfirmationError(
          `Attention : ${this.describeSolde(nom, soldeDest)}. ` +
          `Réduire ce transfert de ${this.formatF(-delta)} fera que ${nom} te devra ` +
          `${this.formatF(-soldeApres)}. Confirmez pour continuer.`
        );
      }
    }

    await prisma.$transaction([
      prisma.transaction.update({ where: { id: retrait.id }, data: { montant: newInt } }),
      prisma.transaction.update({ where: { id: depot.id },   data: { montant: newInt } }),
      prisma.transaction.create({
        data: {
          montant:     newInt,
          type:        'AUDIT_MODIFICATION',
          description: `Modification transfert ${transferId} — ` +
                       `Ancien: ${this.convertFromInt(oldInt)} F, ` +
                       `Nouveau: ${newFloat} F — par ${requester.nomComplet}`,
          envoyeurId:  requester.id,
        },
      }),
    ]);

    return {
      success: true,
      transferId,
      ancienMontant:  this.convertFromInt(oldInt),
      nouveauMontant: newFloat,
      affectsCard: false,
      message: 'Montant du transfert modifié des deux côtés (source et destinataire)',
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // HISTORIQUE ENRICHI AVEC FILTRES
  //
  // Filtres supportés :
  //   - type        : 'DEPOT' | 'RETRAIT' | null (les deux)
  //   - dateDebut   : ISO string — début de plage
  //   - dateFin     : ISO string — fin de plage (incluse, jusqu'à 23:59:59)
  //
  // Les transactions supprimées restent dans la liste (isDeleted: true)
  // mais ne comptent PAS dans le solde ni dans les statistiques.
  // ─────────────────────────────────────────────────────────────────
  async getPartnerHistory(partenaireId, filters = {}) {
    try {
      const partner = await prisma.user.findUnique({
        where: { id: partenaireId, role: 'PARTENAIRE' },
        select: { id: true, nomComplet: true, telephone: true, status: true, createdAt: true }
      });
      if (!partner) throw new Error('Partenaire introuvable');

      // Filtre de base — les supprimées sont INCLUSES (affichées comme telles)
      const baseFilter = {
        partenaireId,
        type: { in: ['DEPOT', 'RETRAIT'] },
      };

      // Filtre par type (dépôt/retrait)
      if (filters.type && ['DEPOT', 'RETRAIT'].includes(filters.type.toUpperCase())) {
        baseFilter.type = filters.type.toUpperCase();
      }

      // Filtre par plage de dates
      if (filters.dateDebut || filters.dateFin) {
        baseFilter.createdAt = {};

        if (filters.dateDebut) {
          const debut = new Date(filters.dateDebut);
          if (!isNaN(debut.getTime())) {
            debut.setHours(0, 0, 0, 0);
            baseFilter.createdAt.gte = debut;
          }
        }

        if (filters.dateFin) {
          const fin = new Date(filters.dateFin);
          if (!isNaN(fin.getTime())) {
            fin.setHours(23, 59, 59, 999);
            baseFilter.createdAt.lte = fin;
          }
        }
      }

      const transactions = await prisma.transaction.findMany({
        where: baseFilter,
        select: {
          id:          true,
          type:        true,
          montant:     true,
          createdAt:   true,
          archived:    true,
          description: true,
          metadata:    true,
          envoyeur: {
            select: {
              id:         true,
              nomComplet: true,
              role:       true,
              status:     true,
            }
          },
        },
        orderBy: { createdAt: 'desc' }
      });

      const isDeletedTx = (tx) => !!tx.description?.startsWith('[SUPPRIMÉ]');

      // Les supprimées ne comptent PAS dans le solde ni les statistiques
      const activeTx = transactions.filter(tx => !isDeletedTx(tx));

      // Statistiques sur les transactions actives filtrées
      let totalDepots = 0, totalRetraits = 0;
      let plusGrosDepot = 0, plusGrosRetrait = 0;
      const montants = [];

      activeTx.forEach(tx => {
        const m = this.convertFromInt(tx.montant);
        montants.push(m);
        if (tx.type === 'DEPOT') {
          totalDepots += m;
          if (m > plusGrosDepot) plusGrosDepot = m;
        } else {
          totalRetraits += m;
          if (m > plusGrosRetrait) plusGrosRetrait = m;
        }
      });

      const solde   = totalDepots - totalRetraits;
      const etat    = solde > 0 ? 'BOUTIQUE_DOIT' : solde < 0 ? 'PARTENAIRE_DOIT' : 'SOLDE';
      const moyenne = montants.length > 0
        ? montants.reduce((a, b) => a + b, 0) / montants.length
        : 0;

      const sorted   = [...activeTx].sort((a, b) =>
        new Date(a.createdAt) - new Date(b.createdAt));
      const derniere = activeTx[0]?.createdAt ?? null;
      const premiere = sorted[0]?.createdAt   ?? null;

      const txFormatted = transactions.map(tx => {
        const m   = this.convertFromInt(tx.montant);
        const emp = tx.envoyeur ?? null;

        let employeStatus = 'ACTIVE';
        if (!emp)                            employeStatus = 'DELETED';
        else if (emp.status === 'SUSPENDED') employeStatus = 'SUSPENDED';

        // Description brute → description propre + infos de suppression
        let description = tx.description ?? '';
        const isDeleted = isDeletedTx(tx);
        let deletedBy   = null;

        if (isDeleted) {
          description = description.replace(/^\[SUPPRIMÉ\]\s*/, '');
          const match = description.match(/\s—\s*supprimé par\s(.+)$/);
          if (match) {
            deletedBy   = match[1];
            description = description.slice(0, match.index);
          }
        }

        // Extraire le commentaire de la description
        // Format : "Label de base | Commentaire utilisateur"
        const isAdminDirect = emp?.role === 'ADMIN';
        let commentaire = null;
        if (isAdminDirect && description.includes(' | ')) {
          commentaire = description.split(' | ').slice(1).join(' | ') || null;
        }

        // Transfert entre partenaires ?
        const transferId = this.parseTransferId(tx.metadata);

        // Libellé lisible + qui a fait l'opération
        let libelle   = null;
        let par       = null;
        let transfert = null;

        if (transferId) {
          const meta       = this.parseTransferMeta(tx.metadata) ?? {};
          const montantStr = `${m.toLocaleString('fr-FR')} F`;

          let autre    = tx.type === 'DEPOT' ? meta.sourceNom : meta.destNom;
          let adminNom = meta.adminNom ?? null;

          // Anciens transferts (sans noms dans metadata) : lecture de la description
          if (!autre || !adminNom) {
            const regex = tx.type === 'DEPOT'
              ? /^Transfert reçu de (.+?) — admin (.+?)(?: \| .*)?$/
              : /^Transfert vers (.+?) — admin (.+?)(?: \| .*)?$/;
            const found = description.match(regex);
            if (found) {
              autre    = autre    ?? found[1];
              adminNom = adminNom ?? found[2];
            }
          }

          par = adminNom;
          libelle = tx.type === 'DEPOT'
            ? `${autre ?? 'Un partenaire'} t'a transféré ${montantStr}`
            : `Tu viens d'envoyer ${montantStr} à ${autre ?? 'un partenaire'}`;
          transfert = {
            sens: tx.type === 'DEPOT' ? 'RECU' : 'ENVOYE',
            autrePartenaire: autre ?? null,
          };
        }

        return {
          id:            tx.id,
          type:          tx.type,
          montant:       m,
          createdAt:     tx.createdAt,
          archived:      tx.archived ?? false,
          description,
          commentaire,                        // ← commentaire optionnel extrait
          isAdminDirect,
          isTransfer:    !!transferId,        // ← true si transfert entre partenaires
          transferId,
          libelle,                            // ← "Alpha t'a transféré 1 000 F"
          par,                                // ← admin qui a fait le transfert
          transfert,                          // ← { sens: 'RECU' | 'ENVOYE', autrePartenaire }
          isDeleted,                          // ← ligne supprimée (reste visible)
          deletedBy,                          // ← qui a supprimé
          superviseur: emp ? {
            id:         emp.id,
            nomComplet: emp.nomComplet,
            role:       emp.role,
            status:     employeStatus,
          } : null,
        };
      });

      return {
        partenaire: {
          id:         partner.id,
          nomComplet: partner.nomComplet,
          telephone:  partner.telephone,
          status:     partner.status,
          createdAt:  partner.createdAt,
        },
        solde: {
          montant:       solde,
          montantAbsolu: Math.abs(solde),
          etat,
          label: etat === 'BOUTIQUE_DOIT'
            ? `Boutique doit ${Math.abs(solde).toLocaleString('fr-FR')} F`
            : etat === 'PARTENAIRE_DOIT'
              ? `Partenaire doit ${Math.abs(solde).toLocaleString('fr-FR')} F`
              : 'Soldé ✅'
        },
        statistiques: {
          totalDepots,
          totalRetraits,
          nombreTransactions:  activeTx.length,
          derniereTransaction: derniere,
          premiereTransaction: premiere,
          moyenneTransaction:  Math.round(moyenne),
          plusGrosDepot,
          plusGrosRetrait,
        },
        // Filtres appliqués — utile pour le frontend
        filtresAppliques: {
          type:      filters.type     ?? null,
          dateDebut: filters.dateDebut ?? null,
          dateFin:   filters.dateFin  ?? null,
        },
        transactions: txFormatted,
      };

    } catch (error) {
      console.error('❌ [PARTNER HISTORY] getPartnerHistory:', error.message);
      throw error;
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // SOLDE SIMPLE
  // ─────────────────────────────────────────────────────────────────
  async getPartnerBalance(partenaireId) {
    const partner = await prisma.user.findUnique({
      where: { id: partenaireId, role: 'PARTENAIRE' },
      select: { id: true, nomComplet: true, telephone: true, status: true, createdAt: true }
    });
    if (!partner) throw new Error('Partenaire introuvable');

    const transactions = await prisma.transaction.findMany({
      where: this.getActiveTransactionFilter(partenaireId),
      select: {
        id: true, type: true, montant: true, createdAt: true, archived: true,
        description: true,
        destinataire: { select: { id: true, nomComplet: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    let totalDepots = 0, totalRetraits = 0;
    transactions.forEach(tx => {
      const m = this.convertFromInt(tx.montant);
      if (tx.type === 'DEPOT')   totalDepots   += m;
      if (tx.type === 'RETRAIT') totalRetraits += m;
    });

    const solde = totalDepots - totalRetraits;
    const etat  = solde > 0 ? 'BOUTIQUE_DOIT' : solde < 0 ? 'PARTENAIRE_DOIT' : 'SOLDE';

    return {
      partenaire: {
        id: partner.id, nomComplet: partner.nomComplet,
        telephone: partner.telephone, status: partner.status
      },
      solde: {
        montant: solde, montantAbsolu: Math.abs(solde), etat,
        label: etat === 'BOUTIQUE_DOIT'
          ? `Boutique doit ${Math.abs(solde).toLocaleString('fr-FR')} F`
          : etat === 'PARTENAIRE_DOIT'
            ? `Partenaire doit ${Math.abs(solde).toLocaleString('fr-FR')} F`
            : 'Soldé ✅'
      },
      statistiques: {
        totalDepots, totalRetraits,
        nombreTransactions: transactions.length,
        derniereTransaction: transactions[0]?.createdAt ?? null
      },
      transactions: transactions.map(tx => ({
        id:          tx.id,
        type:        tx.type,
        montant:     this.convertFromInt(tx.montant),
        createdAt:   tx.createdAt,
        archived:    tx.archived ?? false,
        description: tx.description ?? null,
        superviseur: tx.destinataire?.nomComplet ?? null
      }))
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // SOLDES DE TOUS LES PARTENAIRES + TOTAUX GLOBAUX
  // ─────────────────────────────────────────────────────────────────
  async getAllPartnersBalances() {
    try {
      const partners = await prisma.user.findMany({
        where: { role: 'PARTENAIRE' },
        select: { id: true, nomComplet: true, telephone: true, status: true },
        orderBy: { nomComplet: 'asc' }
      });

      const allTransactions = await prisma.transaction.findMany({
        where: {
          partenaireId: { in: partners.map(p => p.id) },
          type: { in: ['DEPOT', 'RETRAIT'] },
          NOT: { description: { startsWith: '[SUPPRIMÉ]' } }
        },
        select: { partenaireId: true, type: true, montant: true, createdAt: true }
      });

      const txByPartner = {};
      allTransactions.forEach(tx => {
        if (!txByPartner[tx.partenaireId])
          txByPartner[tx.partenaireId] = { depots: 0, retraits: 0, count: 0, derniere: null };
        const m = this.convertFromInt(tx.montant);
        if (tx.type === 'DEPOT')   txByPartner[tx.partenaireId].depots   += m;
        if (tx.type === 'RETRAIT') txByPartner[tx.partenaireId].retraits += m;
        txByPartner[tx.partenaireId].count++;
        if (!txByPartner[tx.partenaireId].derniere || tx.createdAt > txByPartner[tx.partenaireId].derniere)
          txByPartner[tx.partenaireId].derniere = tx.createdAt;
      });

      const partnersList = partners.map(partner => {
        const data  = txByPartner[partner.id] ?? { depots: 0, retraits: 0, count: 0, derniere: null };
        const solde = data.depots - data.retraits;
        const etat  = solde > 0 ? 'BOUTIQUE_DOIT' : solde < 0 ? 'PARTENAIRE_DOIT' : 'SOLDE';
        return {
          id: partner.id, nomComplet: partner.nomComplet,
          telephone: partner.telephone, status: partner.status,
          solde: {
            montant: solde, montantAbsolu: Math.abs(solde), etat,
            label: etat === 'BOUTIQUE_DOIT'
              ? `Boutique doit ${Math.abs(solde).toLocaleString('fr-FR')} F`
              : etat === 'PARTENAIRE_DOIT'
                ? `Partenaire doit ${Math.abs(solde).toLocaleString('fr-FR')} F`
                : 'Soldé ✅'
          },
          statistiques: {
            totalDepots: data.depots, totalRetraits: data.retraits,
            nombreTransactions: data.count, derniereTransaction: data.derniere
          }
        };
      });

      // ── Totaux globaux ──────────────────────────────────────────
      const depotTotal   = partnersList.reduce((acc, p) => acc + p.statistiques.totalDepots,   0);
      const retraitTotal = partnersList.reduce((acc, p) => acc + p.statistiques.totalRetraits, 0);
      const soldeGlobal  = depotTotal - retraitTotal;

      const etatGlobal = soldeGlobal > 0
        ? 'BOUTIQUE_DOIT'       // la boutique doit de l'argent aux partenaires
        : soldeGlobal < 0
          ? 'PARTENAIRE_DOIT'   // les partenaires doivent à la boutique
          : 'SOLDE';

      return {
        partners: partnersList,
        totaux: {
          depotTotal,
          retraitTotal,
          soldeGlobal,
          soldeGlobalAbsolu: Math.abs(soldeGlobal),
          etat: etatGlobal,
          label: etatGlobal === 'BOUTIQUE_DOIT'
            ? `La boutique doit ${Math.abs(soldeGlobal).toLocaleString('fr-FR')} F aux partenaires`
            : etatGlobal === 'PARTENAIRE_DOIT'
              ? `Les partenaires doivent ${Math.abs(soldeGlobal).toLocaleString('fr-FR')} F`
              : 'Tout est soldé ✅'
        }
      };

    } catch (error) {
      console.error('❌ [PARTNER BALANCE] getAllPartnersBalances:', error.message);
      throw error;
    }
  }
}

export default new PartnerBalanceService();