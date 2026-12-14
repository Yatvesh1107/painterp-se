const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');

const app = require('../app');
const connectDB = require('../config/db');
const { ROLES } = require('../config/roles');
const Account = require('../models/account.model');
const Party = require('../models/party.model');
const Site = require('../models/site.model');
const Labour = require('../models/labour.model');
const LabourAttendance = require('../models/labourAttendance.model');
const LabourPayout = require('../models/labourPayout.model');
const SiteExpense = require('../models/siteExpense.model');
const Settings = require('../models/settings.model');
const { cleanupOldSelfies, safeDeleteSelfieFile } = require('../utils/cleanupSelfies');
const { SELFIE_UPLOAD_DIR } = require('../middlewares/upload.middleware');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
);

const getISTDateString = () => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const map = {};
  parts.forEach((p) => {
    map[p.type] = p.value;
  });
  return `${map.year}-${map.month}-${map.day}`;
};

let server;
let baseUrl;
let adminToken;
let supervisorToken;
let labourToken;
let testLabourId;
let testPartyId;
let siteAId;
let siteBId;
let todayAttendanceId;
let createdPayoutId;
let originalSettingsSnapshot = null;

const createdIds = {
  accounts: [],
  parties: [],
  sites: [],
  labours: [],
  attendances: [],
  payouts: [],
  expenses: [],
};
const uploadedFilesToClean = [];

const apiFetch = async (urlPath, options = {}) => {
  const res = await fetch(`${baseUrl}${urlPath}`, options);
  const contentType = res.headers.get('content-type') || '';
  const body = contentType.includes('application/json') ? await res.json() : await res.text();
  return { status: res.status, body, headers: res.headers };
};

describe('Labour Selfie, Live GPS, Shift Timings & Verification Flows', () => {
  before(async () => {
    await connectDB();
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;

    const existingSettings = await Settings.findOne().lean();
    if (existingSettings) {
      originalSettingsSnapshot = { ...existingSettings };
    }

    const hashedPassword = await bcrypt.hash('TestPass123!', 10);
    const suffix = Date.now();

    const adminAcc = await Account.create({
      name: `Selfie Test Admin ${suffix}`,
      email: `selfie-admin-${suffix}@test.painterp`,
      password: hashedPassword,
      role: ROLES.ADMIN,
      isActive: true,
    });
    createdIds.accounts.push(adminAcc._id);

    const supPhone = `98${String(suffix).slice(-8)}`;
    const supAcc = await Account.create({
      name: `Selfie Test Sup ${suffix}`,
      phone: supPhone,
      email: `selfie-sup-${suffix}@test.painterp`,
      password: hashedPassword,
      role: ROLES.SUPERVISOR,
      isActive: true,
    });
    createdIds.accounts.push(supAcc._id);

    const adminLogin = await apiFetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: adminAcc.email, password: 'TestPass123!' }),
    });
    adminToken = adminLogin.body.token;

    const supLogin = await apiFetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: supPhone, password: 'TestPass123!' }),
    });
    supervisorToken = supLogin.body.token;

    const party = await Party.create({
      name: `Selfie Test Party ${suffix}`,
      phone: '9999900001',
    });
    testPartyId = party._id;
    createdIds.parties.push(party._id);

    const siteA = await Site.create({
      siteNumber: `SITE-A-${suffix}`,
      name: `Site Alpha ${suffix}`,
      party: testPartyId,
      status: 'in_progress',
    });
    const siteB = await Site.create({
      siteNumber: `SITE-B-${suffix}`,
      name: `Site Beta ${suffix}`,
      party: testPartyId,
      status: 'in_progress',
    });
    siteAId = siteA._id;
    siteBId = siteB._id;
    createdIds.sites.push(siteA._id, siteB._id);

    const labour = await Labour.create({
      name: `Ramesh Selfie ${suffix}`,
      phone: `97${String(suffix).slice(-8)}`,
      dailyWage: 800,
      skill: 'Painter',
      isActive: true,
    });
    testLabourId = labour._id;
    createdIds.labours.push(labour._id);
  });

  after(async () => {
    for (const relUrl of uploadedFilesToClean) {
      const fullPath = path.join(__dirname, '..', relUrl.replace(/^\//, ''));
      if (fs.existsSync(fullPath)) fs.unlinkSync(fullPath);
    }

    if (originalSettingsSnapshot) {
      await Settings.findByIdAndUpdate(originalSettingsSnapshot._id, originalSettingsSnapshot);
    }

    if (createdIds.expenses.length) {
      await SiteExpense.deleteMany({ _id: { $in: createdIds.expenses } });
    }
    if (createdIds.payouts.length) {
      await LabourPayout.deleteMany({ _id: { $in: createdIds.payouts } });
    }
    if (createdIds.attendances.length) {
      await LabourAttendance.deleteMany({ _id: { $in: createdIds.attendances } });
    }
    if (createdIds.labours.length) {
      await Labour.deleteMany({ _id: { $in: createdIds.labours } });
    }
    if (createdIds.sites.length) {
      await Site.deleteMany({ _id: { $in: createdIds.sites } });
    }
    if (createdIds.parties.length) {
      await Party.deleteMany({ _id: { $in: createdIds.parties } });
    }
    if (createdIds.accounts.length) {
      await Account.deleteMany({ _id: { $in: createdIds.accounts } });
    }

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.connection.close();
  });

  it('Admin creates Labour login, Labour logs in via phone, and RBAC blocks Admin/Supervisor routes', async () => {
    const labourPhone = `96${String(Date.now()).slice(-8)}`;
    const createLoginRes = await apiFetch(`/api/labours/${testLabourId}/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ phone: labourPhone, password: 'Pass1234', isActive: true }),
    });
    assert.equal(createLoginRes.status, 200);
    assert.equal(createLoginRes.body.account.phone, labourPhone);
    createdIds.accounts.push(createLoginRes.body.account._id);

    const loginRes = await apiFetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: labourPhone, password: 'Pass1234' }),
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.body.account.role, ROLES.LABOUR);
    assert.equal(String(loginRes.body.account.labourRef), String(testLabourId));
    labourToken = loginRes.body.token;

    // RBAC: Labour cannot access roster or admin labours list
    const rosterRes = await apiFetch('/api/attendance/roster', {
      headers: { Authorization: `Bearer ${labourToken}` },
    });
    assert.equal(rosterRes.status, 403);

    const todayRes = await apiFetch('/api/attendance/my-today', {
      headers: { Authorization: `Bearer ${labourToken}` },
    });
    assert.equal(todayRes.status, 200);
    assert.equal(todayRes.body.assigned, false);
  });

  it('Blocks Check-In when labour is not pre-assigned to any site for today', async () => {
    const form = new FormData();
    form.append('selfie', new Blob([TINY_PNG], { type: 'image/png' }), 'selfie.png');
    form.append('latitude', '16.7050');
    form.append('longitude', '74.2433');

    const res = await apiFetch('/api/attendance/check-in', {
      method: 'POST',
      headers: { Authorization: `Bearer ${labourToken}` },
      body: form,
    });
    assert.equal(res.status, 400);
    assert.match(res.body.message, /not assigned/i);
  });

  it('Admin configures Shift Timings and Supervisor/Admin pins GPS locations for Site A and Site B', async () => {
    const settingsRes = await apiFetch('/api/settings', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        fullDayInTime: '09:00',
        fullDayOutTime: '18:00',
        firstHalfInTime: '09:00',
        firstHalfOutTime: '13:30',
        secondHalfInTime: '14:00',
        secondHalfOutTime: '18:00',
      }),
    });
    assert.equal(settingsRes.status, 200);
    assert.equal(settingsRes.body.secondHalfInTime, '14:00');

    // Supervisor pins Site A GPS (Morewadi, Kolhapur)
    const pinA = await apiFetch(`/api/sites/${siteAId}/location`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${supervisorToken}`,
      },
      body: JSON.stringify({ latitude: 16.6913, longitude: 74.2255 }),
    });
    assert.equal(pinA.status, 200);

    // Admin pins Site B GPS (Kasaba Bawada, ~5 km away)
    const pinB = await apiFetch(`/api/sites/${siteBId}/location`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ latitude: 16.7295, longitude: 74.2412 }),
    });
    assert.equal(pinB.status, 200);
  });

  it('Multi-site Check-In & Check-Out uploads selfies, computes nearest site distance, and prevents duplicates', async () => {
    const todayStr = getISTDateString();

    // Supervisor assigns Labour to Site A (Morning) + Site B (Afternoon)
    const saveRes = await apiFetch('/api/attendance/save', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${supervisorToken}`,
      },
      body: JSON.stringify({
        dateString: todayStr,
        records: [
          {
            labourId: testLabourId,
            status: 'full_day',
            shifts: [
              { siteId: siteAId, shiftType: 'half_day', halfSlot: 'first_half' },
              { siteId: siteBId, shiftType: 'half_day', halfSlot: 'second_half' },
            ],
            advanceAmount: 100,
          },
        ],
      }),
    });
    assert.equal(saveRes.status, 200);

    // Labour checks in near Site A (~25m away)
    const inForm = new FormData();
    inForm.append('selfie', new Blob([TINY_PNG], { type: 'image/png' }), 'in.png');
    inForm.append('latitude', '16.6915');
    inForm.append('longitude', '74.2256');
    inForm.append('address', 'Morewadi, Kolhapur');

    const checkInRes = await apiFetch('/api/attendance/check-in', {
      method: 'POST',
      headers: { Authorization: `Bearer ${labourToken}` },
      body: inForm,
    });
    assert.equal(checkInRes.status, 200);
    todayAttendanceId = checkInRes.body.attendance._id;
    createdIds.attendances.push(todayAttendanceId);
    uploadedFilesToClean.push(checkInRes.body.attendance.checkIn.selfieUrl);
    assert.equal(checkInRes.body.attendance.verificationStatus, 'pending');
    assert.ok(checkInRes.body.attendance.finalWageAmount >= 0);

    // Duplicate check-in blocked
    const dupInForm = new FormData();
    dupInForm.append('selfie', new Blob([TINY_PNG], { type: 'image/png' }), 'in2.png');
    dupInForm.append('latitude', '16.6915');
    dupInForm.append('longitude', '74.2256');
    const dupInRes = await apiFetch('/api/attendance/check-in', {
      method: 'POST',
      headers: { Authorization: `Bearer ${labourToken}` },
      body: dupInForm,
    });
    assert.equal(dupInRes.status, 400);

    // Labour checks out near Site B (~25m away)
    const outForm = new FormData();
    outForm.append('selfie', new Blob([TINY_PNG], { type: 'image/png' }), 'out.png');
    outForm.append('latitude', '16.7297');
    outForm.append('longitude', '74.2413');
    outForm.append('address', 'Kasaba Bawada, Kolhapur');

    const checkOutRes = await apiFetch('/api/attendance/check-out', {
      method: 'POST',
      headers: { Authorization: `Bearer ${labourToken}` },
      body: outForm,
    });
    assert.equal(checkOutRes.status, 200);
    uploadedFilesToClean.push(checkOutRes.body.attendance.checkOut.selfieUrl);

    // Verification Queue should match Check-In to Site A and Check-Out to Site B within 300m
    const queueRes = await apiFetch(`/api/attendance/verifications?status=pending&date=${todayStr}`, {
      headers: { Authorization: `Bearer ${supervisorToken}` },
    });
    assert.equal(queueRes.status, 200);
    const entry = queueRes.body.find((r) => String(r._id) === String(todayAttendanceId));
    assert.ok(entry);
    assert.match(entry.checkInNearestSiteName, /Site Alpha/);
    assert.ok(entry.checkInDistanceMeters <= 100);
    assert.match(entry.checkOutNearestSiteName, /Site Beta/);
    assert.ok(entry.checkOutDistanceMeters <= 100);
  });

  it('Pending selfie blocks Saturday payout; verification & fine waiver caps never go negative and settle cleanly', async () => {
    const todayStr = getISTDateString();

    // Pending selfie must block payout
    const blockedPay = await apiFetch('/api/payouts/pay', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        labourId: testLabourId,
        startDate: todayStr,
        endDate: todayStr,
        paymentMode: 'cash',
      }),
    });
    assert.equal(blockedPay.status, 400);
    assert.match(blockedPay.body.message, /pending selfie\/GPS verification/i);

    // Simulate extreme late + early fine (e.g. 2000 total) and verify cap keeps finalWageAmount >= 0
    await LabourAttendance.findByIdAndUpdate(todayAttendanceId, {
      lateMinutes: 120,
      lateFineAmount: 800,
      earlyOutMinutes: 120,
      earlyOutFineAmount: 800,
    });

    const approveWithFines = await apiFetch(`/api/attendance/${todayAttendanceId}/verify`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${supervisorToken}`,
      },
      body: JSON.stringify({ action: 'approve', waiveLateFine: false }),
    });
    assert.equal(approveWithFines.status, 200);
    assert.equal(approveWithFines.body.attendance.finalWageAmount, 0); // Capped at 0, never negative!

    // Now waive fines and verify full 800 wage is restored
    const waiveRes = await apiFetch(`/api/attendance/${todayAttendanceId}/verify`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ action: 'approve', waiveLateFine: true, waiveEarlyOutFine: true }),
    });
    assert.equal(waiveRes.status, 200);
    assert.equal(waiveRes.body.attendance.finalWageAmount, 800);

    // Settle payout (800 - 100 advance = 700 net)
    const payRes = await apiFetch('/api/payouts/pay', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({
        labourId: testLabourId,
        startDate: todayStr,
        endDate: todayStr,
        paymentMode: 'upi',
      }),
    });
    assert.equal(payRes.status, 201);
    const payout = payRes.body.payout || payRes.body;
    assert.equal(payout.netPaidAmount, 700);
    createdPayoutId = payout._id;
    createdIds.payouts.push(createdPayoutId);
    (payout.siteBreakdown || []).forEach((sb) => {
      if (sb.siteExpenseId) createdIds.expenses.push(sb.siteExpenseId);
    });

    // Labour sees settled payout in All Payment History (/my-payments)
    const historyRes = await apiFetch('/api/attendance/my-payments?month=all', {
      headers: { Authorization: `Bearer ${labourToken}` },
    });
    assert.equal(historyRes.status, 200);
    assert.equal(historyRes.body.totals.payoutCount, 1);
    assert.equal(historyRes.body.totals.totalPaidNet, 700);
  });

  it('Half-day only (2nd shift afternoon) resolves 14:00-18:00 window and 50% daily wage', async () => {
    const tomorrow = new Date();
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const tomorrowStr = tomorrow.toISOString().split('T')[0];

    const saveHalfRes = await apiFetch('/api/attendance/save', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${supervisorToken}`,
      },
      body: JSON.stringify({
        dateString: tomorrowStr,
        records: [
          {
            labourId: testLabourId,
            status: 'half_day',
            shifts: [{ siteId: siteBId, shiftType: 'half_day', halfSlot: 'second_half' }],
          },
        ],
      }),
    });
    assert.equal(saveHalfRes.status, 200);

    const rec = await LabourAttendance.findOne({ labour: testLabourId, dateString: tomorrowStr });
    assert.ok(rec);
    createdIds.attendances.push(rec._id);
    assert.equal(rec.totalUnits, 0.5);
    assert.equal(rec.totalWageAmount, 400);
    assert.equal(rec.scheduledInTime, '14:00');
    assert.equal(rec.scheduledOutTime, '18:00');
  });

  it('cleanupOldSelfies(15) deletes only approved/rejected selfies >15 days old and never touches pending or other folders', async () => {
    // Safety guard: never deletes outside /uploads/selfies/
    assert.equal(safeDeleteSelfieFile('/uploads/challans/any.jpg'), false);
    assert.equal(safeDeleteSelfieFile('../other-project/secret.png'), false);

    const oldDate = new Date();
    oldDate.setUTCDate(oldDate.getUTCDate() - 20);
    const oldDateStr = oldDate.toISOString().split('T')[0];

    const oldApprovedFile = `test-approved-${Date.now()}.png`;
    const oldPendingFile = `test-pending-${Date.now()}.png`;
    fs.writeFileSync(path.join(SELFIE_UPLOAD_DIR, oldApprovedFile), TINY_PNG);
    fs.writeFileSync(path.join(SELFIE_UPLOAD_DIR, oldPendingFile), TINY_PNG);
    uploadedFilesToClean.push(`/uploads/selfies/${oldPendingFile}`);

    const approvedRec = await LabourAttendance.create({
      date: oldDate,
      dateString: oldDateStr,
      labour: testLabourId,
      status: 'full_day',
      totalUnits: 1.0,
      totalWageAmount: 800,
      finalWageAmount: 800,
      verificationStatus: 'approved',
      checkIn: { time: oldDate, timeString: '09:00', selfieUrl: `/uploads/selfies/${oldApprovedFile}` },
    });
    createdIds.attendances.push(approvedRec._id);

    const pendingLabour = await Labour.create({ name: `Pending Cleanup ${Date.now()}`, dailyWage: 700 });
    createdIds.labours.push(pendingLabour._id);
    const pendingRec = await LabourAttendance.create({
      date: oldDate,
      dateString: oldDateStr,
      labour: pendingLabour._id,
      status: 'full_day',
      totalUnits: 1.0,
      totalWageAmount: 700,
      finalWageAmount: 700,
      verificationStatus: 'pending',
      checkIn: { time: oldDate, timeString: '09:00', selfieUrl: `/uploads/selfies/${oldPendingFile}` },
    });
    createdIds.attendances.push(pendingRec._id);

    const result = await cleanupOldSelfies(15);
    assert.ok(result.filesDeleted >= 1);
    assert.equal(fs.existsSync(path.join(SELFIE_UPLOAD_DIR, oldApprovedFile)), false);
    assert.equal(fs.existsSync(path.join(SELFIE_UPLOAD_DIR, oldPendingFile)), true);

    const refreshedApproved = await LabourAttendance.findById(approvedRec._id);
    assert.equal(refreshedApproved.checkIn.selfieUrl, '');
  });
});
