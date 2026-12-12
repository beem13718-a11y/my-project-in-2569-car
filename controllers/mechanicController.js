const bcrypt = require('bcryptjs');
const db = require('../config/db');

const getAllMechanics = async (req, res) => {
  const search = req.query.search || '';
  const status = req.query.status || '';
  const role = req.query.role || '';
  const selectedMonth = req.query.month || new Date().toISOString().slice(0, 7);

  try {
    let sql = `
      SELECT u.*,
        COUNT(CASE WHEN a.status = 'present' THEN 1 END) AS present_days,
        COUNT(CASE WHEN a.status = 'late' THEN 1 END) AS late_days,
        COUNT(CASE WHEN a.status LIKE 'leave%' THEN 1 END) AS leave_days,
        COUNT(CASE WHEN a.status = 'absent' THEN 1 END) AS absent_days,
        COUNT(CASE WHEN a.status IN ('present', 'late') THEN 1 END) AS work_days,
        COALESCE(SUM(CASE WHEN a.ot_status = 'approved' OR ((a.ot_status IS NULL OR a.ot_status = 'none') AND a.ot_hours > 0) THEN a.ot_hours ELSE 0 END), 0) AS total_ot_hours,
        COUNT(CASE WHEN a.ot_status = 'pending' THEN 1 END) AS pending_ot_count,
        COALESCE(SUM(CASE WHEN a.ot_status = 'pending' THEN a.ot_hours ELSE 0 END), 0) AS pending_ot_hours
      FROM users u
      LEFT JOIN attendances a ON u.id = a.user_id AND DATE_FORMAT(a.work_date, '%Y-%m') = ?
      WHERE u.role != 'owner'
    `;
    const params = [selectedMonth];

    if (search) {
      sql += ' AND (u.fullname LIKE ? OR u.phone LIKE ? OR u.username LIKE ?)';
      const searchParam = `%${search}%`;
      params.push(searchParam, searchParam, searchParam);
    }

    if (status) {
      sql += ' AND u.status = ?';
      params.push(status);
    }

    if (role) {
      sql += ' AND u.role = ?';
      params.push(role);
    }

    sql += ' GROUP BY u.id ORDER BY u.id DESC';

    const [rows] = await db.query(sql, params);

    const [otRows] = await db.query(`
      SELECT id, user_id, work_date, clock_in, clock_out, ot_hours, ot_status, ot_note, notes
      FROM attendances
      WHERE DATE_FORMAT(work_date, '%Y-%m') = ?
        AND (ot_hours > 0 OR ot_status IN ('pending', 'approved', 'rejected') OR clock_out IS NOT NULL)
      ORDER BY work_date DESC
    `, [selectedMonth]);

    const otLogsByUser = {};
    otRows.forEach(r => {
      if (!otLogsByUser[r.user_id]) otLogsByUser[r.user_id] = [];
      const inTime = r.clock_in ? String(r.clock_in).slice(11, 16) : '-';
      const outTime = r.clock_out ? String(r.clock_out).slice(11, 16) : '-';
      otLogsByUser[r.user_id].push({
        id: r.id,
        work_date: r.work_date instanceof Date ? r.work_date.toISOString().split('T')[0] : String(r.work_date).slice(0, 10),
        clock_in: inTime,
        clock_out: outTime,
        ot_hours: parseFloat(r.ot_hours || 0),
        ot_status: r.ot_status || (parseFloat(r.ot_hours || 0) > 0 ? 'approved' : 'none'),
        ot_note: r.ot_note || r.notes || ''
      });
    });

    const mechanicsWithWages = rows.map(m => {
      let baseWage = 0;
      const rate = parseFloat(m.salary_rate || 0);
      const otRate = parseFloat(m.overtime_rate || 60);
      const workedDays = parseInt(m.work_days || 0);
      const absentDays = parseInt(m.absent_days || 0);
      const totalOtHours = parseFloat(m.total_ot_hours || 0);
      const pendingOtCount = parseInt(m.pending_ot_count || 0);
      const pendingOtHours = parseFloat(m.pending_ot_hours || 0);

      if (m.salary_type === 'daily') {
        baseWage = workedDays * rate;
      } else {

        const dailyDeduct = rate / 30;
        baseWage = Math.max(0, rate - (absentDays * dailyDeduct));
      }

      const otWage = totalOtHours * otRate;
      const totalWage = Math.round(baseWage + otWage);

      return {
        ...m,
        baseWage: Math.round(baseWage),
        totalOtHours: parseFloat(totalOtHours.toFixed(2)),
        pendingOtCount: pendingOtCount,
        pendingOtHours: parseFloat(pendingOtHours.toFixed(2)),
        otLogs: otLogsByUser[m.id] || [],
        otWage: Math.round(otWage),
        estimatedWage: totalWage
      };
    });

    res.render('mechanics/index', {
      title: 'ข้อมูลพนักงาน & สรุปวันทำงาน ค่าจ้าง และค่าล่วงเวลา (OT)',
      activePage: 'mechanics',
      mechanics: mechanicsWithWages,
      selectedMonth: selectedMonth,
      search: search,
      status: status,
      role: role
    });
  } catch (err) {
    console.error('Get Staff Error:', err);
    res.status(500).render('error', {
      title: 'เกิดข้อผิดพลาด',
      message: 'ไม่สามารถดึงข้อมูลพนักงานได้'
    });
  }
};

const addMechanic = async (req, res) => {
  const { username, password, fullname, role, phone, skills, salary_type, salary_rate, overtime_rate } = req.body;

  if (!username || !password || !fullname) {
    return res.status(400).json({ success: false, message: 'กรุณากรอกข้อมูลที่จำเป็นให้ครบถ้วน' });
  }

  try {

    const [existing] = await db.query('SELECT id FROM users WHERE username = ?', [username.trim()]);
    if (existing.length > 0) {
      return res.status(400).json({ success: false, message: 'ชื่อผู้ใช้งาน (Username) นี้มีในระบบแล้ว' });
    }

    const assignedRole = role || 'mechanic';
    const hashedPassword = await bcrypt.hash(password, 10);
    const sql = `
      INSERT INTO users (username, password, fullname, role, phone, skills, status, salary_type, salary_rate, overtime_rate)
      VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
    `;
    await db.query(sql, [
      username.trim(),
      hashedPassword,
      fullname.trim(),
      assignedRole,
      phone || null,
      skills || null,
      salary_type || 'daily',
      parseFloat(salary_rate || (salary_type === 'monthly' ? 15000 : 500)),
      parseFloat(overtime_rate || 60)
    ]);

    res.json({ success: true, message: `ลงทะเบียนพนักงานใหม่ [${assignedRole}] พร้อมตั้งค่าอัตราค่าจ้างและ OT สำเร็จ` });
  } catch (err) {
    console.error('Add Staff Error:', err);
    res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการลงทะเบียนพนักงาน' });
  }
};

const editMechanic = async (req, res) => {
  const { id } = req.params;
  const { fullname, role, phone, skills, status, salary_type, salary_rate, overtime_rate } = req.body;

  if (!fullname || !status) {
    return res.status(400).json({ success: false, message: 'กรุณากรอกชื่อและเลือกสถานะการทำงาน' });
  }

  try {
    const assignedRole = role || 'mechanic';
    const sql = `
      UPDATE users
      SET fullname = ?, role = ?, phone = ?, skills = ?, status = ?, salary_type = ?, salary_rate = ?, overtime_rate = ?
      WHERE id = ? AND role != 'owner'
    `;
    const [result] = await db.query(sql, [
      fullname.trim(),
      assignedRole,
      phone || null,
      skills || null,
      status,
      salary_type || 'daily',
      parseFloat(salary_rate || 500),
      parseFloat(overtime_rate || 60),
      id
    ]);

    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลพนักงานที่ต้องการแก้ไข' });
    }

    res.json({ success: true, message: 'แก้ไขข้อมูล อัตราค่าจ้าง และค่าล่วงเวลา (OT) สำเร็จ' });
  } catch (err) {
    console.error('Edit Staff Error:', err);
    res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการอัปเดตข้อมูลพนักงาน' });
  }
};

const paySalary = async (req, res) => {
  const { mechanic_id, month, amount, ot_hours, note } = req.body;

  if (!mechanic_id || !amount) {
    return res.status(400).json({ success: false, message: 'กรุณาระบุข้อมูลการจ่ายเงินให้ครบถ้วน' });
  }

  try {
    const [[staff]] = await db.query('SELECT fullname, role FROM users WHERE id = ?', [mechanic_id]);
    if (!staff) {
      return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลพนักงาน' });
    }

    const payMonth = month || new Date().toISOString().slice(0, 7);
    const otDetail = ot_hours && parseFloat(ot_hours) > 0 ? ` (รวม OT ${ot_hours} ชม.)` : '';
    const title = `จ่ายค่าตอบแทน: คุณ ${staff.fullname} [${staff.role}] งวด ${payMonth}${otDetail}`;

    const sql = `
      INSERT INTO finances (type, amount, payment_method, status, description, transaction_date)
      VALUES ('expense', ?, 'transfer', 'paid', ?, CURRENT_DATE())
    `;
    await db.query(sql, [parseFloat(amount), note || title]);

    res.json({
      success: true,
      message: `บันทึกการจ่ายค่าตอบแทนจำนวน ${(parseFloat(amount)).toLocaleString()} บาท ลงในระบบบัญชีค่าใช้จ่ายสำเร็จ!`
    });
  } catch (err) {
    console.error('Pay Salary Error:', err);
    res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการบันทึกการจ่ายเงิน: ' + err.message });
  }
};

const deleteMechanic = async (req, res) => {
  const { id } = req.params;
  try {
    const [result] = await db.query("UPDATE users SET status = 'inactive' WHERE id = ? AND role != 'owner'", [id]);
    if (result.affectedRows === 0) {
      return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลพนักงาน' });
    }
    res.json({ success: true, message: 'ระงับสถานะพนักงานสำเร็จ' });
  } catch (err) {
    console.error('Delete Staff Error:', err);
    res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการระงับสถานะพนักงาน' });
  }
};

const approveOtDecision = async (req, res) => {
  const { attendanceId } = req.params;
  const { decision, ot_hours } = req.body;

  if (!['approved', 'rejected'].includes(decision)) {
    return res.status(400).json({ success: false, message: 'กรุณาระบุการตัดสินใจที่ถูกต้อง (approved / rejected)' });
  }

  try {
    const [[att]] = await db.query('SELECT * FROM attendances WHERE id = ?', [attendanceId]);
    if (!att) {
      return res.status(404).json({ success: false, message: 'ไม่พบข้อมูลการลงเวลาที่ระบุ' });
    }

    const finalHours = decision === 'rejected' ? 0 : Math.max(0, parseFloat(ot_hours !== undefined ? ot_hours : att.ot_hours) || 0);
    await db.query(
      'UPDATE attendances SET ot_status = ?, ot_hours = ?, ot_approved_at = NOW() WHERE id = ?',
      [decision, finalHours, attendanceId]
    );

    const monthStr = (att.work_date instanceof Date ? att.work_date.toISOString().split('T')[0] : String(att.work_date)).slice(0, 7);
    const [[sumRow]] = await db.query(`
      SELECT
        COALESCE(SUM(CASE WHEN ot_status = 'approved' OR ((ot_status IS NULL OR ot_status = 'none') AND ot_hours > 0) THEN ot_hours ELSE 0 END), 0) AS approved_ot_hours,
        COUNT(CASE WHEN ot_status = 'pending' THEN 1 END) AS pending_ot_count
      FROM attendances
      WHERE user_id = ? AND DATE_FORMAT(work_date, '%Y-%m') = ?
    `, [att.user_id, monthStr]);

    res.json({
      success: true,
      decision: decision,
      otHours: finalHours,
      approvedOtHours: parseFloat(sumRow.approved_ot_hours || 0),
      pendingOtCount: parseInt(sumRow.pending_ot_count || 0),
      message: decision === 'approved'
        ? `อนุมัติ OT จำนวน ${finalHours} ชม. เรียบร้อยแล้ว`
        : 'บันทึกไม่อนุมัติ OT รายการนี้เรียบร้อยแล้ว'
    });
  } catch (err) {
    console.error('OT Decision Error:', err);
    res.status(500).json({ success: false, message: 'เกิดข้อผิดพลาดในการบันทึกผลการอนุมัติ OT: ' + err.message });
  }
};

module.exports = {
  getAllMechanics,
  addMechanic,
  editMechanic,
  paySalary,
  deleteMechanic,
  approveOtDecision
};
