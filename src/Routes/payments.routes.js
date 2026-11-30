const router = require('express').Router();
const controller = require('../Controllers/payments.controller');
const { requireAuth } = require('../Middleware/auth.middleware');

router.post('/orange-money/notification', controller.receiveNotification);
router.use('/orange-money', requireAuth);
router.post('/orange-money/contracts/:id', controller.initiateContractPayment);
router.post('/orange-money/documents/:id', controller.initiateDocumentPayment);
router.get('/orange-money/:orderId', controller.getPaymentStatus);

module.exports = router;
