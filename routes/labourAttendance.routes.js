const express = require('express');
const {
  getDailyAttendance,
  saveDailyAttendance,
  copyFromPreviousDay,
  getAttendanceHistory,
  getMyTodayAttendance,
  getMyPaymentHistory,
  labourCheckIn,
  labourCheckOut,
  getVerificationQueue,
  verifyLabourAttendance,
} = require('../controllers/labourAttendance.controller');
const { protect, authorize } = require('../middlewares/auth.middleware');
const { uploadSelfieImage } = require('../middlewares/upload.middleware');
const { ROLES } = require('../config/roles');

const router = express.Router();

router.use(protect);

// Labour self-attendance routes
router.get('/my-today', authorize(ROLES.LABOUR), getMyTodayAttendance);
router.get('/my-payments', authorize(ROLES.LABOUR), getMyPaymentHistory);
router.post('/check-in', authorize(ROLES.LABOUR), uploadSelfieImage, labourCheckIn);
router.post('/check-out', authorize(ROLES.LABOUR), uploadSelfieImage, labourCheckOut);

// Supervisor & Admin verification routes
router.get('/verifications', authorize(ROLES.ADMIN, ROLES.SUPERVISOR), getVerificationQueue);
router.patch('/:id/verify', authorize(ROLES.ADMIN, ROLES.SUPERVISOR), verifyLabourAttendance);

// Supervisor & Admin roster routes
router.get('/roster', authorize(ROLES.ADMIN, ROLES.SUPERVISOR), getDailyAttendance);
router.post('/save', authorize(ROLES.ADMIN, ROLES.SUPERVISOR), saveDailyAttendance);
router.post('/copy', authorize(ROLES.ADMIN, ROLES.SUPERVISOR), copyFromPreviousDay);
router.get('/history', authorize(ROLES.ADMIN, ROLES.SUPERVISOR), getAttendanceHistory);

module.exports = router;
