const { getAccess, requirePermission, fail } = require('./employeeAccess');
function pageNumber(value) {
    if (value === undefined) return 1;
    if (!/^[1-9]\d{0,5}$/.test(String(value))) throw fail(400, 'Choose a valid page.');
    return Number(value);
}
function createAdminOtpCodes(pool) {
    return { async list(employeeId, query = {}) {
        const page = pageNumber(query.page), limit = 50;
        if (query.q !== undefined && (typeof query.q !== 'string' || query.q.length > 30)) throw fail(400, 'Enter a phone number up to 30 characters.');
        const phone = (query.q || '').trim().replace(/[+\s-]/g, '');
        if (phone && !/^\d{1,20}$/.test(phone)) throw fail(400, 'Search using a phone number.');
        const status = query.status || '';
        if (!['','active','expired','verified'].includes(status)) throw fail(400, 'Choose a valid OTP status.');
        const clauses = [], args = [];
        if (phone) { clauses.push("REPLACE(REPLACE(REPLACE(phone_number,'+',''),'-',''),' ','') LIKE ?"); args.push(`%${phone}%`); }
        if (status === 'active') clauses.push('verified=0 AND expires_at>NOW()');
        if (status === 'expired') clauses.push('verified=0 AND expires_at<=NOW()');
        if (status === 'verified') clauses.push('verified=1');
        const where = clauses.length ? 'WHERE '+clauses.join(' AND ') : '';
        const conn = await pool.getConnection();
        try {
            requirePermission(await getAccess(conn, employeeId), 'otp_codes', 'can_view');
            const [rows] = await conn.query(`SELECT id,phone_number,otp_hash,purpose,attempts,created_at,expires_at,
                CASE WHEN verified=1 THEN 'verified' WHEN expires_at<=NOW() THEN 'expired' ELSE 'active' END AS status
                FROM otp_verifications ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, [...args,limit,(page-1)*limit]);
            const [[count]] = await conn.query(`SELECT COUNT(*) AS total FROM otp_verifications ${where}`, args);
            return { rows: rows.map(row => ({id:row.id,phone_number:row.phone_number,
                // Existing send flows store the numeric code in otp_hash. Never
                // expose a future hash or registration payload as a support code.
                code: /^\d{4,8}$/.test(String(row.otp_hash)) ? String(row.otp_hash) : null,
                purpose:row.purpose,attempts:Number(row.attempts || 0),created_at:row.created_at,expires_at:row.expires_at,status:row.status})),
                pagination:{page,limit,total:Number(count.total),totalPages:Math.ceil(Number(count.total)/limit)} };
        } finally { conn.release(); }
    }};
}
module.exports = {createAdminOtpCodes};
