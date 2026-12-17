// src/controllers/PartnerBalanceController.js
import PartnerBalanceService from '../services/PartnerBalanceService.js';

// 409 : l'opération est possible mais rend un partenaire débiteur
// → le frontend affiche un avertissement et demande confirmation
const sendConfirmationRequired = (res, error) =>
  res.status(409).json({
    success: false,
    code:    'CONFIRMATION_REQUISE',
    message: error.message,
    data:    error.details ?? null,
  });

class PartnerBalanceController {

  // ─────────────────────────────────────────────────────────────────
  // GET /api/partner-balance
  // ─────────────────────────────────────────────────────────────────
  async getAllPartnersBalances(req, res) {
    try {
      const results = await PartnerBalanceService.getAllPartnersBalances();
      // results = { partners: [...], totaux: { depotTotal, retraitTotal, soldeGlobal, ... } }
      res.json({
        success: true,
        message: `${results.partners.length} solde(s) partenaires récupérés`,
        data: results  // ← on passe { partners, totaux } directement
      });
    } catch (error) {
      res.status(500).json({ success: false, message: error.message });
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // GET /api/partner-balance/:partenaireId
  // ─────────────────────────────────────────────────────────────────
  async getPartnerBalance(req, res) {
    try {
      const { partenaireId } = req.params;
      if (!partenaireId)
        return res.status(400).json({ success: false, message: 'ID partenaire requis' });

      const result = await PartnerBalanceService.getPartnerBalance(partenaireId);
      res.json({
        success: true,
        message: `Solde de ${result.partenaire.nomComplet} récupéré`,
        data: result
      });
    } catch (error) {
      const status = error.message.includes('introuvable') ? 404 : 500;
      res.status(status).json({ success: false, message: error.message });
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // GET /api/partner-balance/:partenaireId/history
  //
  // Query params optionnels :
  //   ?type=DEPOT             → filtre par type (DEPOT | RETRAIT)
  //   ?dateDebut=2024-01-01   → début de plage (YYYY-MM-DD)
  //   ?dateFin=2024-01-31     → fin de plage   (YYYY-MM-DD)
  //
  // Exemples :
  //   /history
  //   /history?type=DEPOT
  //   /history?dateDebut=2024-01-01&dateFin=2024-01-31
  //   /history?type=RETRAIT&dateDebut=2024-01-15
  // ─────────────────────────────────────────────────────────────────
  async getPartnerHistory(req, res) {
    try {
      const { partenaireId }           = req.params;
      const { type, dateDebut, dateFin } = req.query;

      if (!partenaireId)
        return res.status(400).json({ success: false, message: 'ID partenaire requis' });

      // Validation du filtre type
      if (type && !['DEPOT', 'RETRAIT'].includes(type.toUpperCase())) {
        return res.status(400).json({
          success: false,
          message: "Le filtre 'type' doit être DEPOT ou RETRAIT"
        });
      }

      // Validation des dates si fournies
      if (dateDebut && isNaN(new Date(dateDebut).getTime())) {
        return res.status(400).json({
          success: false,
          message: "Format dateDebut invalide — utilisez YYYY-MM-DD"
        });
      }
      if (dateFin && isNaN(new Date(dateFin).getTime())) {
        return res.status(400).json({
          success: false,
          message: "Format dateFin invalide — utilisez YYYY-MM-DD"
        });
      }

      const result = await PartnerBalanceService.getPartnerHistory(partenaireId, {
        type:      type      ?? null,
        dateDebut: dateDebut ?? null,
        dateFin:   dateFin   ?? null,
      });

      res.json({
        success: true,
        message: `Historique de ${result.partenaire.nomComplet} récupéré (${result.statistiques.nombreTransactions} transaction(s))`,
        data: result
      });
    } catch (error) {
      const status = error.message.includes('introuvable') ? 404 : 500;
      res.status(status).json({ success: false, message: error.message });
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // POST /api/partner-balance/:partenaireId/transaction
  //
  // Body : { type: 'depot' | 'retrait', montant: number, commentaire?: string }
  //
  // ✅ Sans destinataireId → n'impacte AUCUN superviseur
  // ✅ commentaire optionnel → visible dans l'historique partenaire uniquement
  // ─────────────────────────────────────────────────────────────────
  async createAdminDirectTransaction(req, res) {
    try {
      const { partenaireId }              = req.params;
      const { type, montant, commentaire } = req.body;
      const adminId                        = req.user?.id;

      if (!partenaireId)
        return res.status(400).json({ success: false, message: 'ID partenaire requis' });

      if (!adminId)
        return res.status(401).json({ success: false, message: 'Non authentifié' });

      if (!type || !['depot', 'retrait'].includes(type))
        return res.status(400).json({
          success: false,
          message: "Type invalide — valeurs acceptées : 'depot' ou 'retrait'"
        });

      const montantFloat = parseFloat(montant);
      if (!montant || isNaN(montantFloat) || montantFloat <= 0)
        return res.status(400).json({
          success: false,
          message: 'Montant invalide — doit être un nombre positif'
        });

      // Validation longueur commentaire si fourni
      if (commentaire && commentaire.trim().length > 200) {
        return res.status(400).json({
          success: false,
          message: 'Commentaire trop long — maximum 200 caractères'
        });
      }

      const result = await PartnerBalanceService.createAdminDirectTransaction(
        adminId,
        partenaireId,
        type,
        montantFloat,
        commentaire ?? null   // ← commentaire optionnel
      );

      res.status(201).json({
        success: true,
        message: `${type === 'depot' ? 'Dépôt' : 'Retrait'} de ${montantFloat.toLocaleString('fr-FR')} F effectué pour ${result.partenaire}`,
        data: result
      });

    } catch (error) {
      const status =
        error.message.includes('introuvable') ? 404 :
        error.message.includes('suspendu')    ? 403 :
        error.message.includes('invalide')    ? 400 : 500;
      res.status(status).json({ success: false, message: error.message });
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // PATCH /api/partner-balance/transaction/:transactionId/montant
  //
  // Body : { montant: number, confirmerDecouvert?: boolean }
  // Auth : ADMIN ou SUPERVISEUR propriétaire
  //
  // Comportement :
  //   - Modifie le montant de la transaction
  //   - Si superviseur impliqué → recompute snapshot → card mise à jour
  //   - Si transaction admin directe → impact historique partenaire uniquement
  //   - Si transfert entre partenaires → modifie les deux côtés
  //     (409 CONFIRMATION_REQUISE si quelqu'un passe en négatif)
  // ─────────────────────────────────────────────────────────────────
  async updateTransactionMontant(req, res) {
    try {
      const { transactionId } = req.params;
      const { montant, confirmerDecouvert } = req.body;
      const requesterId       = req.user?.id;

      if (!requesterId)
        return res.status(401).json({ success: false, message: 'Non authentifié' });

      if (montant === undefined || montant === null)
        return res.status(400).json({ success: false, message: 'Le champ montant est requis' });

      const montantFloat = parseFloat(montant);
      if (isNaN(montantFloat) || montantFloat <= 0)
        return res.status(400).json({
          success: false,
          message: 'Montant invalide — doit être un nombre positif'
        });

      const result = await PartnerBalanceService.updateTransactionMontant(
        transactionId,
        montantFloat,
        requesterId,
        { confirmerDecouvert: confirmerDecouvert === true }
      );

      res.json({
        success: true,
        message: `Montant modifié : ${result.ancienMontant.toLocaleString('fr-FR')} F → ${result.nouveauMontant.toLocaleString('fr-FR')} F`,
        data: result
      });

    } catch (error) {
      console.error('❌ [UPDATE MONTANT]', error?.code ?? '', error?.message ?? error);
      if (error?.code === 'CONFIRMATION_REQUISE') return sendConfirmationRequired(res, error);
      const msg    = String(error?.message ?? '');
      const status =
        msg.includes('introuvable') ? 404 :
        msg.includes('Permission')  ? 403 :
        msg.includes('supprimé')    ? 409 : 400;
      res.status(status).json({ success: false, message: msg || 'Erreur lors de la modification' });
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // POST /api/partner-balance/transfer
  //
  // Body : { sourcePartenaireId, destPartenaireId, montant,
  //          commentaire?, confirmerDecouvert? }
  // Auth : ADMIN uniquement
  //
  // ✅ Autorisé même si le solde de la source est insuffisant : son solde
  //    passe en négatif ("la source te doit X")
  // ✅ Dans ce cas, confirmerDecouvert: true est OBLIGATOIRE,
  //    sinon 409 CONFIRMATION_REQUISE (rien n'est créé)
  // ✅ Crée un retrait chez la source + un dépôt chez le destinataire (atomique)
  // ✅ Aucun impact sur les cards superviseurs
  // ─────────────────────────────────────────────────────────────────
  async transferBetweenPartners(req, res) {
    try {
      const { sourcePartenaireId, destPartenaireId, montant, commentaire, confirmerDecouvert } = req.body;
      const adminId = req.user?.id;

      if (!adminId)
        return res.status(401).json({ success: false, message: 'Non authentifié' });

      if (!sourcePartenaireId || !destPartenaireId)
        return res.status(400).json({
          success: false,
          message: 'Partenaire source et partenaire destinataire requis'
        });

      if (sourcePartenaireId === destPartenaireId)
        return res.status(400).json({
          success: false,
          message: 'Le partenaire source et le destinataire doivent être différents'
        });

      const montantFloat = parseFloat(montant);
      if (!montant || isNaN(montantFloat) || montantFloat <= 0)
        return res.status(400).json({
          success: false,
          message: 'Montant invalide — doit être un nombre positif'
        });

      if (commentaire && commentaire.trim().length > 200)
        return res.status(400).json({
          success: false,
          message: 'Commentaire trop long — maximum 200 caractères'
        });

      const result = await PartnerBalanceService.createPartnerTransfer(
        adminId,
        sourcePartenaireId,
        destPartenaireId,
        montantFloat,
        commentaire ?? null,
        confirmerDecouvert === true      // ← confirmation explicite du découvert
      );

      res.status(201).json({
        success: true,
        message: result.message,
        data: result
      });

    } catch (error) {
      // Affiche la vraie erreur dans le terminal du backend
      console.error('❌ [TRANSFER]', error?.code ?? '', error?.message ?? error);
      if (error?.code === 'CONFIRMATION_REQUISE') return sendConfirmationRequired(res, error);
      const msg    = String(error?.message ?? '');
      const status =
        msg.includes('introuvable') ? 404 :
        msg.includes('suspendu')    ? 403 : 400;
      res.status(status).json({ success: false, message: msg || 'Erreur lors du transfert' });
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // DELETE /api/partner-balance/transaction/:transactionId
  //        ?confirmerDecouvert=true
  //
  // Auth : ADMIN ou SUPERVISEUR propriétaire
  //
  // Comportement :
  //   - Suppression LOGIQUE → préfixe [SUPPRIMÉ] dans la description
  //   - Si superviseur impliqué → recompute snapshot → card mise à jour
  //   - Si transaction admin directe → aucun impact sur les cards
  //   - Si transfert entre partenaires → supprime les deux côtés
  //     (409 CONFIRMATION_REQUISE si le destinataire passe en négatif)
  // ─────────────────────────────────────────────────────────────────
  async deleteTransaction(req, res) {
    try {
      const { transactionId } = req.params;
      const requesterId       = req.user?.id;

      if (!requesterId)
        return res.status(401).json({ success: false, message: 'Non authentifié' });

      const result = await PartnerBalanceService.deleteTransaction(
        transactionId,
        requesterId,
        { confirmerDecouvert: req.query.confirmerDecouvert === 'true' }
      );

      res.json({
        success: true,
        message: result.message,
        data: result
      });

    } catch (error) {
      console.error('❌ [DELETE TX]', error?.code ?? '', error?.message ?? error);
      if (error?.code === 'CONFIRMATION_REQUISE') return sendConfirmationRequired(res, error);
      const msg    = String(error?.message ?? '');
      const status =
        msg.includes('introuvable')    ? 404 :
        msg.includes('Permission')     ? 403 :
        msg.includes('Vous ne pouvez') ? 403 :
        msg.includes('déjà supprimé')  ? 409 : 400;
      res.status(status).json({ success: false, message: msg || 'Erreur lors de la suppression' });
    }
  }
}

export default new PartnerBalanceController();