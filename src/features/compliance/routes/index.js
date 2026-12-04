// src/features/compliance/routes/index.js
const express = require('express');
const auditRoutes = require('./auditRoutes');
const complianceRoutes = require('./complianceRoutes');
const consentRoutes = require('./consentRoutes');
const dataGovernanceRoutes = require('./dataGovernanceRoutes');
const { authenticateJWT, authorizeRoles } = require('../../../shared/middlewares/authMiddleware');

const router = express.Router();

// Security: every compliance endpoint exposes or changes other people's data
// (audit logs, exports, anonymisation, bulk consent changes), and the
// controllers do no role checks of their own. Restrict the whole area to admins.
// No patient- or pharmacy-facing frontend calls these routes.
router.use(authenticateJWT, authorizeRoles('admin', 'super_admin'));

router.use('/audit', auditRoutes);
router.use('/', complianceRoutes); // Base compliance routes
router.use('/consent', consentRoutes);
router.use('/governance', dataGovernanceRoutes);

module.exports = router;
