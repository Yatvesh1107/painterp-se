const bcrypt = require('bcryptjs');
const Labour = require('../models/labour.model');
const Account = require('../models/account.model');
const { ROLES } = require('../config/roles');

const getLabours = async (req, res) => {
  try {
    const { search, activeOnly, skill } = req.query;
    let query = {};

    if (activeOnly !== 'false') {
      query.isActive = true;
    }

    if (skill) {
      query.skill = skill;
    }

    if (search && search.trim()) {
      const s = search.trim();
      query.$or = [
        { name: { $regex: s, $options: 'i' } },
        { phone: { $regex: s, $options: 'i' } },
        { skill: { $regex: s, $options: 'i' } },
      ];
    }

    const labours = await Labour.find(query)
      .populate('account', 'phone isActive lastLoginAt')
      .sort({ name: 1 });
    res.status(200).json(labours);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const getLabourById = async (req, res) => {
  try {
    const labour = await Labour.findById(req.params.id).populate('account', 'phone isActive lastLoginAt');
    if (!labour) {
      return res.status(404).json({ message: 'Labour not found' });
    }
    res.status(200).json(labour);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const createLabour = async (req, res) => {
  try {
    const { name, phone, dailyWage, skill, address, notes, shiftStartTime, shiftEndTime } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ message: 'Labour name is required' });
    }

    const wage = Number(dailyWage);
    if (isNaN(wage) || wage < 0) {
      return res.status(400).json({ message: 'Valid daily wage is required' });
    }

    const labour = await Labour.create({
      name: name.trim(),
      phone: phone?.trim() || '',
      dailyWage: wage,
      shiftStartTime: shiftStartTime?.trim() || '09:00',
      shiftEndTime: shiftEndTime?.trim() || '18:00',
      skill: skill?.trim() || 'Painter',
      address: address?.trim() || '',
      notes: notes?.trim() || '',
      isActive: true,
      createdBy: req.account?._id,
    });

    res.status(201).json(labour);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const updateLabour = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, dailyWage, skill, address, notes, isActive, shiftStartTime, shiftEndTime } = req.body;

    const labour = await Labour.findById(id);
    if (!labour) {
      return res.status(404).json({ message: 'Labour not found' });
    }

    if (name !== undefined) labour.name = name.trim();
    if (phone !== undefined) labour.phone = phone.trim();
    if (dailyWage !== undefined) labour.dailyWage = Math.max(0, Number(dailyWage) || 0);
    if (shiftStartTime !== undefined) labour.shiftStartTime = shiftStartTime.trim() || '09:00';
    if (shiftEndTime !== undefined) labour.shiftEndTime = shiftEndTime.trim() || '18:00';
    if (skill !== undefined) labour.skill = skill.trim();
    if (address !== undefined) labour.address = address.trim();
    if (notes !== undefined) labour.notes = notes.trim();
    if (isActive !== undefined) labour.isActive = Boolean(isActive);

    await labour.save();
    res.status(200).json(labour);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

const deleteLabour = async (req, res) => {
  try {
    const { id } = req.params;
    const labour = await Labour.findById(id);
    if (!labour) {
      return res.status(404).json({ message: 'Labour not found' });
    }

    // Soft delete by deactivating
    labour.isActive = false;
    await labour.save();

    res.status(200).json({ message: 'Labour deactivated successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Admin creates or updates a labour's login credentials (phone + password)
const manageLabourLogin = async (req, res) => {
  try {
    const { id } = req.params;
    const { phone, password, isActive } = req.body;

    const labour = await Labour.findById(id);
    if (!labour) {
      return res.status(404).json({ message: 'Labour not found' });
    }

    const rawPhone = (phone !== undefined ? phone : labour.phone || '').trim();
    const cleanPhone = rawPhone.replace(/\D/g, '');

    if (!cleanPhone || cleanPhone.length < 10) {
      return res.status(400).json({ message: 'A valid 10-digit phone number is required for login' });
    }

    // Check if this labour already has a linked account
    let account = labour.account ? await Account.findById(labour.account).select('+password') : null;

    // Ensure phone is not taken by another account
    const duplicate = await Account.findOne({
      $or: [{ phone: cleanPhone }, { phone: rawPhone }],
      ...(account ? { _id: { $ne: account._id } } : {}),
    });
    if (duplicate) {
      return res.status(400).json({
        message: `Phone number "${rawPhone}" is already used by another account (${duplicate.name})`,
      });
    }

    if (account) {
      account.name = labour.name;
      account.phone = cleanPhone;
      if (password && password.trim().length > 0) {
        if (password.trim().length < 4) {
          return res.status(400).json({ message: 'Password must be at least 4 characters long' });
        }
        account.password = await bcrypt.hash(password.trim(), 10);
      }
      if (isActive !== undefined) {
        account.isActive = Boolean(isActive);
      }
      await account.save();
    } else {
      if (!password || password.trim().length < 4) {
        return res.status(400).json({ message: 'Password must be at least 4 characters long' });
      }
      const hashedPassword = await bcrypt.hash(password.trim(), 10);
      account = await Account.create({
        name: labour.name,
        phone: cleanPhone,
        email: `${cleanPhone}.${labour._id}@labour.painterp`,
        password: hashedPassword,
        role: ROLES.LABOUR,
        labourRef: labour._id,
        isActive: isActive !== undefined ? Boolean(isActive) : true,
      });
      labour.account = account._id;
    }

    if (!labour.phone) {
      labour.phone = rawPhone;
    }
    await labour.save();

    res.status(200).json({
      message: 'Labour login saved successfully',
      account: {
        _id: account._id,
        phone: account.phone,
        isActive: account.isActive,
        lastLoginAt: account.lastLoginAt,
      },
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

module.exports = {
  getLabours,
  getLabourById,
  createLabour,
  updateLabour,
  deleteLabour,
  manageLabourLogin,
};
