const fs = require('fs');
const path = require('path');
const LabourAttendance = require('../models/labourAttendance.model');
const { SELFIE_UPLOAD_DIR } = require('../middlewares/upload.middleware');

const safeDeleteSelfieFile = (selfieUrl) => {
  if (!selfieUrl || typeof selfieUrl !== 'string' || !selfieUrl.startsWith('/uploads/selfies/')) {
    return false;
  }
  const filename = path.basename(selfieUrl);
  const resolved = path.resolve(SELFIE_UPLOAD_DIR, filename);
  if (!resolved.startsWith(path.resolve(SELFIE_UPLOAD_DIR) + path.sep)) {
    return false;
  }
  if (fs.existsSync(resolved)) {
    fs.unlinkSync(resolved);
    return true;
  }
  return false;
};

/**
 * Deletes verified/rejected selfie image files older than `retentionDays` (default 15).
 * Only touches PaintErp's own `uploads/selfies/` files referenced in `LabourAttendance`.
 * Pending selfies and all attendance/GPS/wage records are preserved.
 */
const cleanupOldSelfies = async (retentionDays = 15) => {
  const cutoff = new Date();
  cutoff.setUTCDate(cutoff.getUTCDate() - retentionDays);
  const cutoffDateString = cutoff.toISOString().split('T')[0];

  const records = await LabourAttendance.find({
    dateString: { $lt: cutoffDateString },
    verificationStatus: { $in: ['approved', 'rejected'] },
    $or: [
      { 'checkIn.selfieUrl': { $regex: '^/uploads/selfies/' } },
      { 'checkOut.selfieUrl': { $regex: '^/uploads/selfies/' } },
    ],
  });

  let filesDeleted = 0;
  for (const rec of records) {
    let changed = false;
    if (rec.checkIn?.selfieUrl?.startsWith('/uploads/selfies/')) {
      if (safeDeleteSelfieFile(rec.checkIn.selfieUrl)) filesDeleted++;
      rec.checkIn.selfieUrl = '';
      changed = true;
    }
    if (rec.checkOut?.selfieUrl?.startsWith('/uploads/selfies/')) {
      if (safeDeleteSelfieFile(rec.checkOut.selfieUrl)) filesDeleted++;
      rec.checkOut.selfieUrl = '';
      changed = true;
    }
    if (changed) {
      await rec.save();
    }
  }

  return { recordsCleaned: records.length, filesDeleted };
};

module.exports = { cleanupOldSelfies, safeDeleteSelfieFile };
