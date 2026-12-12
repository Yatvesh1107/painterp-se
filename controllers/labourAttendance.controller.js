const Labour = require('../models/labour.model');
const LabourAttendance = require('../models/labourAttendance.model');
const LabourPayout = require('../models/labourPayout.model');
const Site = require('../models/site.model');
const Settings = require('../models/settings.model');

// Helper to normalize date string YYYY-MM-DD
const normalizeDate = (dateStr) => {
  if (!dateStr) {
    return getISTDateTime().dateString;
  }
  return dateStr.trim().split('T')[0];
};

// Get current date & time in IST (Asia/Kolkata)
const getISTDateTime = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const map = {};
  parts.forEach((p) => {
    map[p.type] = p.value;
  });
  const hour = map.hour === '24' ? '00' : map.hour;
  const dateString = `${map.year}-${map.month}-${map.day}`;
  const timeString = `${hour}:${map.minute}`;
  const totalMinutes = Number(hour) * 60 + Number(map.minute);
  return { dateString, timeString, totalMinutes };
};

const parseTimeToMinutes = (timeStr = '09:00') => {
  const [h, m] = String(timeStr || '09:00').split(':').map(Number);
  return (isNaN(h) ? 9 : h) * 60 + (isNaN(m) ? 0 : m);
};

// Haversine distance in meters between two GPS coordinates
const getDistanceMeters = (lat1, lon1, lat2, lon2) => {
  if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return null;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
};

// Best-effort reverse geocode (OpenStreetMap Nominatim, 2.5s timeout, never blocks punch)
const reverseGeocodeLocation = async (lat, lng) => {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=16`,
      {
        headers: { 'User-Agent': 'PaintErp/1.0' },
        signal: controller.signal,
      }
    );
    clearTimeout(timer);
    if (!res.ok) return '';
    const data = await res.json();
    const addr = data.address || {};
    const parts = [
      addr.road || addr.neighbourhood || addr.suburb || addr.village,
      addr.city_district || addr.town || addr.city || addr.county,
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(', ');
    if (data.display_name) return data.display_name.split(',').slice(0, 2).join(',').trim();
    return '';
  } catch {
    return '';
  }
};

// Resolve scheduled In/Out times from Admin Settings based on Full Day vs 1st Half vs 2nd Half
const resolveShiftWindow = (shifts = [], settings = null) => {
  const fullIn = settings?.fullDayInTime || '09:00';
  const fullOut = settings?.fullDayOutTime || '18:00';

  if (Array.isArray(shifts) && shifts.length === 1 && shifts[0].shiftType === 'half_day') {
    if (shifts[0].halfSlot === 'second_half') {
      return {
        scheduledInTime: settings?.secondHalfInTime || '14:00',
        scheduledOutTime: settings?.secondHalfOutTime || '18:00',
      };
    }
    return {
      scheduledInTime: settings?.firstHalfInTime || '09:00',
      scheduledOutTime: settings?.firstHalfOutTime || '13:30',
    };
  }

  return { scheduledInTime: fullIn, scheduledOutTime: fullOut };
};

// Strict late fine: 9:01-9:30 = ₹50, 9:31-10:00 = ₹100, 10:01-10:30 = ₹150...
const calculateLateFine = (checkInMinutes, scheduledInTime = '09:00', maxWage = 0) => {
  const scheduledMinutes = parseTimeToMinutes(scheduledInTime);
  const lateMinutes = Math.max(0, checkInMinutes - scheduledMinutes);
  const rawFine = lateMinutes > 0 ? Math.ceil(lateMinutes / 30) * 50 : 0;
  const cappedFine = maxWage > 0 ? Math.min(rawFine, maxWage) : rawFine;
  return { lateMinutes, lateFineAmount: cappedFine };
};

// Strict early-out fine: ₹50 per 30 mins left before scheduledOutTime
const calculateEarlyOutFine = (checkOutMinutes, scheduledOutTime = '18:00', maxWage = 0) => {
  const scheduledMinutes = parseTimeToMinutes(scheduledOutTime);
  const earlyOutMinutes = Math.max(0, scheduledMinutes - checkOutMinutes);
  const rawFine = earlyOutMinutes > 0 ? Math.ceil(earlyOutMinutes / 30) * 50 : 0;
  const cappedFine = maxWage > 0 ? Math.min(rawFine, maxWage) : rawFine;
  return { earlyOutMinutes, earlyOutFineAmount: cappedFine };
};

// Keep finalWageAmount and shift.wageAmount consistent with late + early-out fines / waivers
const applyFinalWageToShifts = (record, dailyWage) => {
  const gross = record.totalWageAmount || 0;
  if (record.verificationStatus === 'rejected') {
    record.finalWageAmount = 0;
    record.shifts.forEach((s) => {
      s.wageAmount = 0;
    });
    return;
  }

  const effectiveLateFine = record.lateFineWaived ? 0 : (record.lateFineAmount || 0);
  const effectiveEarlyFine = record.earlyOutFineWaived ? 0 : (record.earlyOutFineAmount || 0);
  const totalDeduction = Math.min(gross, effectiveLateFine + effectiveEarlyFine);
  const net = Math.max(0, Math.round((gross - totalDeduction) * 100) / 100);
  record.finalWageAmount = net;

  if (record.shifts && record.shifts.length > 0) {
    if (gross <= 0) {
      record.shifts.forEach((s) => {
        s.wageAmount = 0;
      });
    } else {
      let distributed = 0;
      record.shifts.forEach((s, idx) => {
        const baseShiftWage = Math.round((dailyWage || 0) * (s.units || 0) * 100) / 100;
        if (idx === record.shifts.length - 1) {
          s.wageAmount = Math.max(0, Math.round((net - distributed) * 100) / 100);
        } else {
          const share = Math.round(((baseShiftWage / gross) * net) * 100) / 100;
          s.wageAmount = share;
          distributed += share;
        }
      });
    }
  }
};

const getDailyAttendance = async (req, res) => {
  try {
    const dateString = normalizeDate(req.query.date);
    const targetDate = new Date(`${dateString}T00:00:00.000Z`);

    // Fetch all active labours
    const allLabours = await Labour.find({ isActive: true }).sort({ name: 1 });

    // Fetch existing attendance records for this date
    const existingRecords = await LabourAttendance.find({ dateString })
      .populate('labour')
      .populate('shifts.site', 'name siteNumber address');

    const recordMap = {};
    existingRecords.forEach((rec) => {
      if (rec.labour?._id) {
        recordMap[rec.labour._id.toString()] = rec;
      }
    });

    // Merge: ensure every labour has a roster entry
    const roster = allLabours.map((labour) => {
      const rec = recordMap[labour._id.toString()];
      if (rec) {
        return {
          labourId: labour._id,
          labourName: labour.name,
          labourPhone: labour.phone,
          dailyWage: labour.dailyWage,
          skill: labour.skill,
          attendanceId: rec._id,
          status: rec.status, // 'scheduled', 'present', 'half_day', 'absent'
          shifts: rec.shifts.map((s) => ({
            siteId: s.site?._id || s.site,
            siteName: s.site?.name || 'Selected Site',
            siteNumber: s.site?.siteNumber || '',
            shiftType: s.shiftType,
            halfSlot: s.halfSlot || (s.shiftType === 'half_day' ? 'first_half' : 'full_day'),
            units: s.units,
            wageAmount: s.wageAmount,
            notes: s.notes || '',
          })),
          totalUnits: rec.totalUnits,
          totalWageAmount: rec.totalWageAmount,
          scheduledInTime: rec.scheduledInTime || labour.shiftStartTime || '09:00',
          scheduledOutTime: rec.scheduledOutTime || labour.shiftEndTime || '18:00',
          checkIn: rec.checkIn || null,
          checkOut: rec.checkOut || null,
          lateMinutes: rec.lateMinutes || 0,
          lateFineAmount: rec.lateFineAmount || 0,
          lateFineWaived: rec.lateFineWaived || false,
          earlyOutMinutes: rec.earlyOutMinutes || 0,
          earlyOutFineAmount: rec.earlyOutFineAmount || 0,
          earlyOutFineWaived: rec.earlyOutFineWaived || false,
          finalWageAmount: rec.finalWageAmount !== undefined ? rec.finalWageAmount : rec.totalWageAmount,
          verificationStatus: rec.verificationStatus || 'not_applicable',
          advanceAmount: rec.advanceAmount || 0,
          advancePaymentMode: rec.advancePaymentMode || 'cash',
          advanceNotes: rec.advanceNotes || '',
          isPaid: rec.isPaid,
          hasRecord: true,
        };
      }

      // Default unscheduled labour
      return {
        labourId: labour._id,
        labourName: labour.name,
        labourPhone: labour.phone,
        dailyWage: labour.dailyWage,
        skill: labour.skill,
        attendanceId: null,
        status: 'scheduled',
        shifts: [],
        totalUnits: 0,
        totalWageAmount: 0,
        advanceAmount: 0,
        advancePaymentMode: 'cash',
        advanceNotes: '',
        isPaid: false,
        hasRecord: false,
      };
    });

    res.status(200).json({
      dateString,
      date: targetDate,
      totalLabours: allLabours.length,
      scheduledCount: existingRecords.length,
      roster,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const saveDailyAttendance = async (req, res) => {
  try {
    const { dateString, records } = req.body;

    if (!dateString) {
      return res.status(400).json({ message: 'Date string (YYYY-MM-DD) is required' });
    }

    if (!Array.isArray(records)) {
      return res.status(400).json({ message: 'Records array is required' });
    }

    const targetDate = new Date(`${dateString}T00:00:00.000Z`);
    const savedResults = [];
    const settings = await Settings.findOne().lean();
    let skippedPaidCount = 0;

    // Pre-fetch all active labours to ensure correct wage calculation
    const labourIds = records.map((r) => r.labourId);
    const labours = await Labour.find({ _id: { $in: labourIds } });
    const labourMap = {};
    labours.forEach((l) => {
      labourMap[l._id.toString()] = l;
    });

    for (const item of records) {
      const labour = labourMap[item.labourId];
      if (!labour) continue;

      const dailyWage = labour.dailyWage || 0;
      let totalUnits = 0;
      let shifts = [];

      if (item.status === 'absent') {
        totalUnits = 0;
        shifts = [];
      } else {
        // Calculate units and shifts
        const rawShifts = Array.isArray(item.shifts) ? item.shifts : [];
        for (const s of rawShifts) {
          if (!s.siteId) continue;
          const shiftType = s.shiftType === 'half_day' ? 'half_day' : 'full_day';
          const halfSlot = s.halfSlot || (shiftType === 'half_day' ? 'first_half' : 'full_day');
          const units = shiftType === 'half_day' ? 0.5 : 1.0;
          const wageAmount = Math.round(dailyWage * units * 100) / 100;

          shifts.push({
            site: s.siteId,
            shiftType,
            halfSlot,
            units,
            wageAmount,
            notes: s.notes?.trim() || '',
          });
          totalUnits += units;
        }

        // Cap total units per day at 1.0 standard or sum of half-days
        totalUnits = Math.min(1.0, totalUnits);
      }

      const totalWageAmount = Math.round(dailyWage * totalUnits * 100) / 100;
      const advanceAmount = Math.max(0, Number(item.advanceAmount) || 0);

      // Check if attendance already exists
      let record = await LabourAttendance.findOne({
        labour: labour._id,
        dateString,
      });

      const { scheduledInTime, scheduledOutTime } = resolveShiftWindow(shifts, settings);

      if (record) {
        if (record.isPaid) {
          // Cannot modify attendance already settled in Saturday payout!
          skippedPaidCount++;
          savedResults.push(record);
          continue;
        }

        record.status = item.status || (totalUnits > 0 ? (totalUnits === 0.5 ? 'half_day' : 'present') : 'absent');
        record.shifts = shifts;
        record.totalUnits = totalUnits;
        record.totalWageAmount = totalWageAmount;
        record.scheduledInTime = scheduledInTime;
        record.scheduledOutTime = scheduledOutTime;
        record.advanceAmount = advanceAmount;
        record.advancePaymentMode = item.advancePaymentMode || 'cash';
        record.advanceNotes = item.advanceNotes?.trim() || '';
        record.confirmedBy = req.account?._id;
        applyFinalWageToShifts(record, dailyWage);
        await record.save();
      } else {
        record = await LabourAttendance.create({
          date: targetDate,
          dateString,
          labour: labour._id,
          status: item.status || (totalUnits > 0 ? (totalUnits === 0.5 ? 'half_day' : 'present') : 'scheduled'),
          shifts,
          totalUnits,
          totalWageAmount,
          scheduledInTime,
          scheduledOutTime,
          finalWageAmount: totalWageAmount,
          advanceAmount,
          advancePaymentMode: item.advancePaymentMode || 'cash',
          advanceNotes: item.advanceNotes?.trim() || '',
          isPaid: false,
          assignedBy: req.account?._id,
          confirmedBy: req.account?._id,
        });
      }

      savedResults.push(record);
    }

    res.status(200).json({
      message: 'Daily attendance saved successfully',
      dateString,
      savedCount: savedResults.length - skippedPaidCount,
      skippedPaidCount,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const copyFromPreviousDay = async (req, res) => {
  try {
    const { fromDate, toDate } = req.body;

    if (!fromDate || !toDate) {
      return res.status(400).json({ message: 'fromDate and toDate are required' });
    }

    const prevRecords = await LabourAttendance.find({ dateString: fromDate });
    if (prevRecords.length === 0) {
      return res.status(404).json({ message: `No attendance records found on ${fromDate}` });
    }

    const targetDate = new Date(`${toDate}T00:00:00.000Z`);
    let copiedCount = 0;

    for (const prev of prevRecords) {
      // Don't overwrite if already marked on toDate
      const existing = await LabourAttendance.findOne({
        labour: prev.labour,
        dateString: toDate,
      });

      if (!existing) {
        await LabourAttendance.create({
          date: targetDate,
          dateString: toDate,
          labour: prev.labour,
          status: 'scheduled',
          shifts: prev.shifts.map((s) => ({
            site: s.site,
            shiftType: s.shiftType,
            halfSlot: s.halfSlot || (s.shiftType === 'half_day' ? 'first_half' : 'full_day'),
            units: s.units,
            wageAmount: s.wageAmount,
            notes: 'Copied from ' + fromDate,
          })),
          totalUnits: prev.totalUnits,
          totalWageAmount: prev.totalWageAmount,
          advanceAmount: 0,
          isPaid: false,
          assignedBy: req.account?._id,
        });
        copiedCount++;
      }
    }

    res.status(200).json({
      message: `Successfully copied ${copiedCount} labour assignments from ${fromDate} to ${toDate}`,
      copiedCount,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getAttendanceHistory = async (req, res) => {
  try {
    const { startDate, endDate, labourId, siteId } = req.query;
    let query = {};

    if (startDate && endDate) {
      query.dateString = { $gte: startDate, $lte: endDate };
    } else if (startDate) {
      query.dateString = { $gte: startDate };
    }

    if (labourId) {
      query.labour = labourId;
    }

    if (siteId) {
      query['shifts.site'] = siteId;
    }

    const history = await LabourAttendance.find(query)
      .populate('labour', 'name phone dailyWage skill')
      .populate('shifts.site', 'name siteNumber')
      .populate('assignedBy', 'name role')
      .populate('confirmedBy', 'name role')
      .sort({ dateString: -1 });

    res.status(200).json(history);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// --- LABOUR SELFIE + GPS ATTENDANCE & VERIFICATION ---

const getMyTodayAttendance = async (req, res) => {
  try {
    const labourId = req.account?.labourRef;
    if (!labourId) {
      return res.status(403).json({ message: 'No labour profile linked to this account' });
    }

    const labour = await Labour.findById(labourId);
    if (!labour) {
      return res.status(404).json({ message: 'Labour profile not found' });
    }

    const { dateString, timeString, totalMinutes } = getISTDateTime();

    const attendance = await LabourAttendance.findOne({
      labour: labourId,
      dateString,
    }).populate('shifts.site', 'name siteNumber address');

    const history = await LabourAttendance.find({
      labour: labourId,
      dateString: { $lt: dateString },
    })
      .populate('shifts.site', 'name siteNumber')
      .sort({ dateString: -1 })
      .limit(14);

    // Compute unpaid wages summary (what labour is owed for current unsettled work)
    const unpaidRecords = await LabourAttendance.find({
      labour: labourId,
      isPaid: false,
    }).lean();

    let unpaidDays = 0;
    let unpaidBaseWages = 0;
    let unpaidFines = 0;
    let unpaidEarnedWages = 0;
    let unpaidAdvances = 0;
    let pendingVerificationDays = 0;

    unpaidRecords.forEach((rec) => {
      if (rec.verificationStatus === 'pending') pendingVerificationDays += 1;
      if (rec.verificationStatus === 'rejected') {
        unpaidAdvances += rec.advanceAmount || 0;
        return;
      }
      const base = rec.totalWageAmount || 0;
      const latePart = rec.lateFineWaived ? 0 : (rec.lateFineAmount || 0);
      const earlyPart = rec.earlyOutFineWaived ? 0 : (rec.earlyOutFineAmount || 0);
      const fine = Math.min(base, latePart + earlyPart);
      const earned =
        rec.finalWageAmount !== undefined && rec.checkIn?.time
          ? rec.finalWageAmount
          : Math.max(0, base - fine);

      unpaidDays += rec.totalUnits || 0;
      unpaidBaseWages += base;
      unpaidFines += fine;
      unpaidEarnedWages += earned;
      unpaidAdvances += rec.advanceAmount || 0;
    });

    const unpaidSummary = {
      daysCount: Math.round(unpaidDays * 10) / 10,
      baseWages: Math.round(unpaidBaseWages * 100) / 100,
      totalFines: Math.round(unpaidFines * 100) / 100,
      earnedWages: Math.round(unpaidEarnedWages * 100) / 100,
      totalAdvances: Math.round(unpaidAdvances * 100) / 100,
      netPayable: Math.max(0, Math.round((unpaidEarnedWages - unpaidAdvances) * 100) / 100),
      pendingVerificationDays,
    };

    const recentPayouts = await LabourPayout.find({ labour: labourId })
      .sort({ payoutDate: -1 })
      .limit(5)
      .select('payoutNumber startDate endDate payoutDate totalDays grossWages totalAdvances netPaidAmount paymentMode');

    const isAssigned = Boolean(
      attendance &&
        attendance.status !== 'absent' &&
        Array.isArray(attendance.shifts) &&
        attendance.shifts.length > 0
    );

    const settings = await Settings.findOne().lean();
    const { scheduledInTime, scheduledOutTime } = attendance
      ? resolveShiftWindow(attendance.shifts, settings)
      : {
          scheduledInTime: settings?.fullDayInTime || '09:00',
          scheduledOutTime: settings?.fullDayOutTime || '18:00',
        };

    const maxWage = attendance?.totalWageAmount || labour.dailyWage;
    const previewFine = calculateLateFine(totalMinutes, scheduledInTime, maxWage);
    const previewEarlyOut = calculateEarlyOutFine(totalMinutes, scheduledOutTime, maxWage);

    res.status(200).json({
      dateString,
      timeString,
      labour: {
        _id: labour._id,
        name: labour.name,
        phone: labour.phone,
        dailyWage: labour.dailyWage,
        shiftStartTime: scheduledInTime,
        shiftEndTime: scheduledOutTime,
        skill: labour.skill,
      },
      assigned: isAssigned,
      attendance,
      previewLate: previewFine,
      previewEarlyOut,
      unpaidSummary,
      recentPayouts,
      history,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Full payment & attendance history for logged-in labour (filterable by YYYY-MM month)
const getMyPaymentHistory = async (req, res) => {
  try {
    const labourId = req.account?.labourRef;
    if (!labourId) {
      return res.status(403).json({ message: 'No labour profile linked to this account' });
    }

    const { month } = req.query; // optional 'YYYY-MM' or 'all'

    const payoutQuery = { labour: labourId };
    const attendanceQuery = { labour: labourId };

    if (month && month !== 'all' && /^\d{4}-\d{2}$/.test(month)) {
      const [y, m] = month.split('-').map(Number);
      const startDt = new Date(Date.UTC(y, m - 1, 1, 0, 0, 0));
      const endDt = new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
      payoutQuery.payoutDate = { $gte: startDt, $lte: endDt };
      attendanceQuery.dateString = { $regex: `^${month}-` };
    }

    const [payouts, attendanceLogs] = await Promise.all([
      LabourPayout.find(payoutQuery)
        .populate('siteBreakdown.site', 'name siteNumber')
        .sort({ payoutDate: -1 }),
      LabourAttendance.find(attendanceQuery)
        .populate('shifts.site', 'name siteNumber')
        .sort({ dateString: -1 })
        .limit(120),
    ]);

    const totals = payouts.reduce(
      (acc, p) => {
        acc.totalPaidNet += p.netPaidAmount || 0;
        acc.totalGrossWages += p.grossWages || 0;
        acc.totalAdvances += p.totalAdvances || 0;
        acc.totalDaysPaid += p.totalDays || 0;
        return acc;
      },
      { totalPaidNet: 0, totalGrossWages: 0, totalAdvances: 0, totalDaysPaid: 0 }
    );

    res.status(200).json({
      month: month || 'all',
      totals: {
        payoutCount: payouts.length,
        totalPaidNet: Math.round(totals.totalPaidNet * 100) / 100,
        totalGrossWages: Math.round(totals.totalGrossWages * 100) / 100,
        totalAdvances: Math.round(totals.totalAdvances * 100) / 100,
        totalDaysPaid: Math.round(totals.totalDaysPaid * 10) / 10,
      },
      payouts,
      attendanceLogs,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const labourCheckIn = async (req, res) => {
  try {
    const labourId = req.account?.labourRef;
    if (!labourId) {
      return res.status(403).json({ message: 'No labour profile linked to this account' });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'Live selfie photo is required for check-in' });
    }

    const lat = Number(req.body.latitude);
    const lng = Number(req.body.longitude);
    if (isNaN(lat) || isNaN(lng)) {
      return res.status(400).json({ message: 'Live GPS location (latitude & longitude) is required' });
    }

    const labour = await Labour.findById(labourId);
    if (!labour) {
      return res.status(404).json({ message: 'Labour profile not found' });
    }

    const now = new Date();
    const { dateString, timeString, totalMinutes } = getISTDateTime(now);

    const attendance = await LabourAttendance.findOne({
      labour: labourId,
      dateString,
    });

    if (!attendance || attendance.status === 'absent' || !attendance.shifts || attendance.shifts.length === 0) {
      return res.status(400).json({
        message: 'You are not assigned to any site for today. Please contact your Supervisor.',
      });
    }

    if (attendance.checkIn && attendance.checkIn.time) {
      return res.status(400).json({ message: 'Morning check-in already submitted for today' });
    }

    const settings = await Settings.findOne().lean();
    const { scheduledInTime, scheduledOutTime } = resolveShiftWindow(attendance.shifts, settings);
    const { lateMinutes, lateFineAmount } = calculateLateFine(
      totalMinutes,
      scheduledInTime,
      attendance.totalWageAmount || labour.dailyWage
    );

    const resolvedAddress = req.body.address?.trim() || (await reverseGeocodeLocation(lat, lng));
    attendance.scheduledInTime = scheduledInTime;
    attendance.scheduledOutTime = scheduledOutTime;
    attendance.checkIn = {
      time: now,
      timeString,
      selfieUrl: `/uploads/selfies/${req.file.filename}`,
      latitude: lat,
      longitude: lng,
      accuracy: req.body.accuracy ? Number(req.body.accuracy) : undefined,
      address: resolvedAddress,
    };
    attendance.lateMinutes = lateMinutes;
    attendance.lateFineAmount = lateFineAmount;
    attendance.lateFineWaived = false;
    attendance.verificationStatus = 'pending';

    applyFinalWageToShifts(attendance, labour.dailyWage);
    await attendance.save();

    const populated = await LabourAttendance.findById(attendance._id).populate(
      'shifts.site',
      'name siteNumber address'
    );

    res.status(200).json({
      message:
        lateFineAmount > 0
          ? `Checked in at ${timeString} (${lateMinutes}m late, ₹${lateFineAmount} deduction). Sent for verification.`
          : `Checked in on time at ${timeString}! Sent for verification.`,
      attendance: populated,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const labourCheckOut = async (req, res) => {
  try {
    const labourId = req.account?.labourRef;
    if (!labourId) {
      return res.status(403).json({ message: 'No labour profile linked to this account' });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'Live selfie photo is required for check-out' });
    }

    const lat = Number(req.body.latitude);
    const lng = Number(req.body.longitude);
    if (isNaN(lat) || isNaN(lng)) {
      return res.status(400).json({ message: 'Live GPS location (latitude & longitude) is required' });
    }

    const labour = await Labour.findById(labourId);
    const now = new Date();
    const { dateString, timeString, totalMinutes } = getISTDateTime(now);

    const attendance = await LabourAttendance.findOne({
      labour: labourId,
      dateString,
    });

    if (!attendance || !attendance.checkIn || !attendance.checkIn.time) {
      return res.status(400).json({ message: 'Please complete Morning Check-In before Check-Out' });
    }

    if (attendance.checkOut && attendance.checkOut.time) {
      return res.status(400).json({ message: 'Evening check-out already submitted for today' });
    }

    const settings = await Settings.findOne().lean();
    const { scheduledOutTime } = resolveShiftWindow(attendance.shifts, settings);
    const remainingCap = Math.max(
      0,
      (attendance.totalWageAmount || 0) - (attendance.lateFineWaived ? 0 : attendance.lateFineAmount || 0)
    );
    const { earlyOutMinutes, earlyOutFineAmount } = calculateEarlyOutFine(
      totalMinutes,
      attendance.scheduledOutTime || scheduledOutTime,
      remainingCap
    );

    const resolvedAddress = req.body.address?.trim() || (await reverseGeocodeLocation(lat, lng));
    attendance.scheduledOutTime = attendance.scheduledOutTime || scheduledOutTime;
    attendance.checkOut = {
      time: now,
      timeString,
      selfieUrl: `/uploads/selfies/${req.file.filename}`,
      latitude: lat,
      longitude: lng,
      accuracy: req.body.accuracy ? Number(req.body.accuracy) : undefined,
      address: resolvedAddress,
    };
    attendance.earlyOutMinutes = earlyOutMinutes;
    attendance.earlyOutFineAmount = earlyOutFineAmount;
    attendance.earlyOutFineWaived = false;

    applyFinalWageToShifts(attendance, labour?.dailyWage || 0);
    await attendance.save();

    const populated = await LabourAttendance.findById(attendance._id).populate(
      'shifts.site',
      'name siteNumber address'
    );

    res.status(200).json({
      message:
        earlyOutFineAmount > 0
          ? `Checked out at ${timeString} (${earlyOutMinutes}m early, ₹${earlyOutFineAmount} deduction).`
          : `Checked out on time at ${timeString}!`,
      attendance: populated,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getVerificationQueue = async (req, res) => {
  try {
    const { date, status } = req.query;
    const query = {
      'checkIn.time': { $exists: true },
    };

    if (date && date !== 'all') {
      query.dateString = normalizeDate(date);
    }

    if (status && status !== 'all') {
      query.verificationStatus = status;
    }

    const records = await LabourAttendance.find(query)
      .populate('labour', 'name phone dailyWage skill shiftStartTime shiftEndTime')
      .populate('shifts.site', 'name siteNumber address location')
      .populate('verifiedBy', 'name role')
      .sort({ dateString: -1, 'checkIn.time': -1 })
      .lean();

    const getNearestAssignedSite = (lat, lng, shifts = []) => {
      if (lat == null || lng == null) return null;
      let best = null;
      for (const s of shifts) {
        const site = s.site;
        if (site?.location?.latitude == null || site?.location?.longitude == null) continue;
        const meters = getDistanceMeters(lat, lng, site.location.latitude, site.location.longitude);
        if (meters != null && (!best || meters < best.meters)) {
          best = { siteId: site._id, siteName: site.name, meters };
        }
      }
      return best;
    };

    const enriched = records.map((rec) => {
      const checkInNearest = getNearestAssignedSite(
        rec.checkIn?.latitude,
        rec.checkIn?.longitude,
        rec.shifts
      );
      const checkOutNearest = getNearestAssignedSite(
        rec.checkOut?.latitude,
        rec.checkOut?.longitude,
        rec.shifts
      );

      return {
        ...rec,
        checkInDistanceMeters: checkInNearest?.meters ?? null,
        checkInNearestSiteName: checkInNearest?.siteName || '',
        checkOutDistanceMeters: checkOutNearest?.meters ?? null,
        checkOutNearestSiteName: checkOutNearest?.siteName || '',
      };
    });

    res.status(200).json(enriched);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const verifyLabourAttendance = async (req, res) => {
  try {
    const { id } = req.params;
    const { action, waiveLateFine, waiveEarlyOutFine, customLateFine, verificationNotes } = req.body;

    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({ message: "action must be 'approve' or 'reject'" });
    }

    const record = await LabourAttendance.findById(id).populate('labour');
    if (!record) {
      return res.status(404).json({ message: 'Attendance record not found' });
    }

    if (record.isPaid) {
      return res.status(400).json({ message: 'Cannot modify verification after Saturday payout is settled' });
    }

    record.verificationStatus = action === 'approve' ? 'approved' : 'rejected';
    record.verifiedBy = req.account?._id;
    record.verifiedAt = new Date();
    if (verificationNotes !== undefined) {
      record.verificationNotes = verificationNotes.trim();
    }

    if (waiveLateFine === true) {
      record.lateFineWaived = true;
      if (waiveEarlyOutFine === undefined) {
        record.earlyOutFineWaived = true;
      }
    } else if (customLateFine !== undefined && customLateFine !== '' && customLateFine !== null) {
      record.lateFineWaived = false;
      record.lateFineAmount = Math.max(0, Math.min(record.totalWageAmount || 0, Number(customLateFine) || 0));
    } else if (waiveLateFine === false) {
      record.lateFineWaived = false;
    }

    if (waiveEarlyOutFine === true) {
      record.earlyOutFineWaived = true;
    } else if (waiveEarlyOutFine === false) {
      record.earlyOutFineWaived = false;
    }

    applyFinalWageToShifts(record, record.labour?.dailyWage || 0);
    await record.save();

    const populated = await LabourAttendance.findById(record._id)
      .populate('labour', 'name phone dailyWage skill shiftStartTime shiftEndTime')
      .populate('shifts.site', 'name siteNumber address')
      .populate('verifiedBy', 'name role');

    res.status(200).json({
      message: action === 'approve' ? 'Attendance approved' : 'Attendance rejected',
      attendance: populated,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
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
};
