const pool = require('../db/Connect_Db');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const axios = require('axios');
const FormData = require('form-data');
const {USER_PHONE_SQL,phoneArgs,acquirePhoneLock,releasePhoneLock}=require('../services/appUserIdentity');
const { formatDriverCode } = require('../utils/driverHelper');

const REVIEW_NUMBERS = ['03112032255', '03112032256'];
const STATIC_OTP = '123456';

const sendSMS = async (mobile) => {
    try {
        const form = new FormData();
        form.append('mobile', mobile);

        const response = await axios.post('https://nexuscodelab.com/calling/send_otp.php', form, {
            headers: {
                ...form.getHeaders()
            }
        });

        if (response.data && response.data.sent && response.data.opt) {
            return response.data.opt.toString();
        }
        throw new Error("Failed to send SMS via external API");
    } catch (error) {
        console.error("SMS API Error:", error.message);
        throw error;
    }
};

const cleanupOTPs = async (pool) => {
    let conn;
    try {
        conn = await pool.getConnection();
        await conn.query("DELETE FROM otp_verifications WHERE expires_at < NOW() OR verified = 1");
    } catch (err) {
        console.error("OTP Cleanup Error:", err);
    } finally {
        if (conn) conn.release();
    }
};

const authController = {
    sendOtp: async (req, res) => {
        const { phone_number } = req.body;
        if (!phone_number) return res.status(400).json({ success: false, message: "Phone number is required" });

        try {
            const normalizedPhone = phone_number.replace(/-/g, '');
            await cleanupOTPs(pool);
            const otp = await sendSMS(normalizedPhone);
            const expires_at = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

            let conn;
            try {
                conn = await pool.getConnection();
                // Delete any existing OTP for this phone+purpose to prevent duplicates
                await conn.query("DELETE FROM otp_verifications WHERE phone_number = ? AND purpose = ?", [normalizedPhone, 'general']);
                await conn.query(
                    "INSERT INTO otp_verifications (phone_number, otp_hash, expires_at, purpose) VALUES (?, ?, ?, ?)",
                    [normalizedPhone, otp, expires_at, 'general']
                );

                res.json({ success: true, message: "OTP sent successfully" });
            } finally {
                if (conn) conn.release();
            }
        } catch (err) {
            console.error("OTP Error:", err);
            res.status(500).json({ success: false, message: "Error sending OTP", error: err.message });
        }
    },

    verifyOtp: async (req, res) => {
        const { phone_number, otp } = req.body;
        if (!phone_number || !otp) return res.status(400).json({ success: false, message: "Phone number and OTP are required" });

        let conn, phoneLock;
        try {
            conn = await pool.getConnection();
            const normalizedPhone = phone_number.replace(/-/g, '');
            const [rows] = await conn.query("SELECT * FROM otp_verifications WHERE phone_number = ? AND verified = 0 AND expires_at > NOW()", [normalizedPhone]);

            if (rows.length === 0) return res.status(400).json({ success: false, message: "Invalid or expired OTP" });

            const otpData = rows[0];
            console.log(`🔑 OTP Compare: received='${otp}' stored='${otpData.otp_hash}'`);
            const valid = otp.toString().trim() === otpData.otp_hash.toString().trim();
            if (!valid) {
                await conn.query("UPDATE otp_verifications SET attempts = attempts + 1 WHERE phone_number = ?", [normalizedPhone]);
                return res.status(400).json({ success: false, message: "Invalid OTP" });
            }

            if(otpData.purpose==='register')phoneLock=await acquirePhoneLock(conn,normalizedPhone);
            await conn.beginTransaction();

            let user;
            if (otpData.purpose === 'register') {
                const [existingAccount]=await conn.query(`SELECT User_ID_Pk FROM users WHERE ${USER_PHONE_SQL} LIMIT 2 FOR UPDATE`,phoneArgs(normalizedPhone));
                if(existingAccount.length)throw Object.assign(new Error('This phone already has an account. Please sign in.'),{status:409});
                const payload = JSON.parse(otpData.payload);
                const uniqueId = crypto.randomBytes(16).toString('hex');

                // Create User
                const [userResult] = await conn.query(
                    `INSERT INTO users (User_Name, Email, Password, Mobile, Role, Unique_ID) 
                     VALUES (?, ?, ?, ?, ?, ?)`,
                    [payload.full_name, payload.email || null, payload.password, normalizedPhone, 'rider', uniqueId]
                );

                const userId = userResult.insertId;

                const [newUserRows] = await conn.query("SELECT * FROM users WHERE User_ID_Pk = ?", [userId]);
                user = newUserRows[0];
            } else {
                // Customer OTP must never issue privileged admin tokens.
                const [userRows] = await conn.query(
                    "SELECT * FROM users WHERE REPLACE(Mobile, '-', '') = ? AND (Role IS NULL OR LOWER(TRIM(Role)) NOT IN ('driver', 'admin', 'superadmin') AND LOWER(TRIM(COALESCE(Role, ''))) <> 'employee') ORDER BY User_ID_Pk ASC",
                    [normalizedPhone]
                );
                if (userRows.length === 0) {
                    await conn.rollback();
                    return res.status(404).json({ success: false, message: "User not found" });
                }
                user = userRows[0];
            }

            if (['admin', 'superadmin', 'employee'].includes(String(user.Role || '').trim().toLowerCase())) {
                await conn.rollback();
                return res.status(403).json({ success: false, message: "Admin accounts must use the admin sign-in endpoint." });
            }

            // Cleanup OTP
            await conn.query("DELETE FROM otp_verifications WHERE phone_number = ?", [normalizedPhone]);
            await conn.commit();

            const token = jwt.sign(
                { userId: user.User_ID_Pk, role: user.Role, phone: user.Mobile },
                process.env.JWT_SECRET || 'your_fallback_secret',
                { expiresIn: '3650d' } // 10 years lifetime session
            );

            const responseData = {
                success: true,
                message: "OTP verified successfully",
                token,
                user: {
                    id: user.User_ID_Pk,
                    name: user.User_Name,
                    email: user.Email,
                    role: user.Role,
                    phone: user.Mobile,
                    photo: user.User_Pic
                }
            };

            // If driver, add extra data
            if (user.Role === 'driver') {
                const [driverRows] = await conn.query("SELECT * FROM drivers WHERE phone = ?", [phone_number]);
                if (driverRows.length > 0) {
                    const d = driverRows[0];
                    responseData.driver_profile = {
                        ...d,
                        driver_code: formatDriverCode(d.id),
                    };
                }
            }

            res.json(responseData);
        } catch (err) {
            if (conn) await conn.rollback();
            console.error("Verify OTP Error:", err);
            res.status(err.status||500).json({success:false,message:err.status?err.message:"Error verifying OTP"});
        } finally {
            if(conn){await releasePhoneLock(conn,phoneLock);conn.release();}
        }
    },

    register: async (req, res) => {
        const { full_name, phone, password, confirm_password } = req.body;
        const email = typeof req.body.email === 'string' ? req.body.email.trim() || null : null;

        if (!phone || !password || !full_name) {
            return res.status(400).json({ success: false, message: "Missing required fields" });
        }

        if ((req.body.email != null && typeof req.body.email !== 'string') ||
            (email && (email.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))) {
            return res.status(400).json({ success: false, message: "Enter a valid email address." });
        }

        if (password !== confirm_password) {
            return res.status(400).json({ success: false, message: "Passwords do not match" });
        }

        let conn;
        try {
            conn = await pool.getConnection();
            const normalizedPhone = phone.replace(/-/g, '');

            // Check if user already exists
            const [existing] = await conn.query("SELECT * FROM users WHERE REPLACE(Mobile, '-', '') = ? OR Email = ?", [normalizedPhone, email]);
            if (existing.length > 0) {
                return res.status(400).json({ success: false, message: "User already exists with this phone or email" });
            }

            await cleanupOTPs(pool);
            const otp = await sendSMS(normalizedPhone);
            const hashedPassword = await bcrypt.hash(password, 10);
            const expires_at = new Date(Date.now() + 10 * 60 * 1000);

            const payload = JSON.stringify({ full_name, email, password: hashedPassword });

            // Delete any existing OTP for this phone+purpose to prevent duplicates
            await conn.query("DELETE FROM otp_verifications WHERE phone_number = ? AND purpose = ?", [normalizedPhone, 'register']);
            await conn.query(
                "INSERT INTO otp_verifications (phone_number, otp_hash, expires_at, purpose, payload) VALUES (?, ?, ?, ?, ?)",
                [normalizedPhone, otp, expires_at, 'register', payload]
            );

            res.status(200).json({
                success: true,
                message: "Registration OTP sent successfully. Please verify to complete account creation."
            });
        } catch (err) {
            console.error("Register Error:", err);
            res.status(500).json({ success: false, message: "Registration failed", error: err.message });
        } finally {
            if (conn) conn.release();
        }
    },

    login: async (req, res) => {
        const { phone, password } = req.body;

        if (!phone || !password) return res.status(400).json({ success: false, message: "Phone and password required" });

        let conn;
        try {
            conn = await pool.getConnection();
            const normalizedPhone = phone.replace(/-/g, '');
            // Admins sign in with email/password/security code through /admin-login.
            const [rows] = await conn.query(
                "SELECT * FROM users WHERE REPLACE(Mobile, '-', '') = ? AND (Role IS NULL OR LOWER(TRIM(Role)) NOT IN ('driver', 'admin', 'superadmin') AND LOWER(TRIM(COALESCE(Role, ''))) <> 'employee') ORDER BY User_ID_Pk ASC LIMIT 1",
                [normalizedPhone]
            );
            if (rows.length === 0) return res.status(401).json({ success: false, message: "Invalid credentials" });

            const user = rows[0];

            // Check if account is deleted
            if (user.AccountDeleted === 1 || user.AccountDeleted === true) {
                return res.status(403).json({
                    success: false,
                    account_deleted: true,
                    message: "Your account has been deleted. Please appeal to recover your account."
                });
            }

            const storedHash = user.Password != null ? String(user.Password) : '';
            if (!storedHash) {
                return res.status(400).json({
                    success: false,
                    message: "No password set for this account. Please use Forgot password to set one, or sign up again."
                });
            }
            const valid = await bcrypt.compare(String(password), storedHash);
            if (!valid) return res.status(401).json({ success: false, message: "Invalid credentials" });

            await cleanupOTPs(pool);

            let otp;
            const isReviewer = REVIEW_NUMBERS.includes(normalizedPhone);
            if (isReviewer) {
                otp = STATIC_OTP;
                console.log(`🤖 Reviewer Login detected for ${normalizedPhone}. Using static OTP: ${otp}`);
            } else {
                otp = await sendSMS(normalizedPhone);
            }

            const expires_at = new Date(Date.now() + 10 * 60 * 1000);

            // Delete any existing OTP for this phone+purpose to prevent duplicates
            await conn.query("DELETE FROM otp_verifications WHERE phone_number = ? AND purpose = ?", [normalizedPhone, 'login']);
            await conn.query(
                "INSERT INTO otp_verifications (phone_number, otp_hash, expires_at, purpose) VALUES (?, ?, ?, ?)",
                [normalizedPhone, otp, expires_at, 'login']
            );
            console.log("OTP:", otp);
            res.json({
                success: true,
                message: isReviewer ? "Credentials valid. Reviewer mode active." : "Credentials valid. OTP sent for verification.",
                otp: isReviewer ? otp : undefined
            });
        } catch (err) {
            console.error("Login Error:", err);
            res.status(500).json({ success: false, message: "Login failed", error: err.message });
        } finally {
            if (conn) conn.release();
        }
    },

    logout: (req, res) => {
        // Since we use JWT, logout is usually handled on the client by deleting the token.
        // But we can send a success response.
        res.json({ success: true, message: "Logged out successfully" });
    },

    driverSendOtp: async (req, res) => {
        const { phone } = req.body;
        if (!phone) return res.status(400).json({ success: false, message: "Phone number is required" });

        let conn;
        try {
            conn = await pool.getConnection();
            // Normalize input phone by removing any dashes
            const normalizedPhone = phone.replace(/-/g, '');

            // Resolve driver using phone in users table OR phone in drivers table
            const [userRowsForPhone] = await conn.query(
                "SELECT User_ID_Pk FROM users WHERE REPLACE(Mobile, '-', '') = ?",
                [normalizedPhone]
            );

            let driverRows = [];
            if (userRowsForPhone.length > 0) {
                const [rowsByUserId] = await conn.query(
                    "SELECT * FROM drivers WHERE User_ID_FK = ?",
                    [userRowsForPhone[0].User_ID_Pk]
                );
                driverRows = rowsByUserId;
            }

            if (driverRows.length === 0) {
                const [rowsByPhone] = await conn.query(
                    "SELECT * FROM drivers WHERE REPLACE(phone, '-', '') = ?",
                    [normalizedPhone]
                );
                driverRows = rowsByPhone;
            }

            if (driverRows.length === 0) {
                return res.status(404).json({ success: false, message: "Driver not registered. Please contact your franchise." });
            }

            const driver = driverRows[0];

            // Check if account is deleted (AccountDeleted lives in users table)
            const [userRows] = await conn.query(
                "SELECT AccountDeleted FROM users WHERE REPLACE(Mobile, '-', '') = ? LIMIT 1",
                [normalizedPhone]
            );
            if (userRows.length > 0 && (userRows[0].AccountDeleted === 1 || userRows[0].AccountDeleted === true)) {
                return res.status(403).json({
                    success: false,
                    account_deleted: true,
                    message: "Your account has been deleted. Please appeal to recover your account."
                });
            }

            if (driver.status === 'blocked' || driver.status === 'inactive') {
                return res.status(403).json({ success: false, message: `Your account is ${driver.status}. Please contact support.` });
            }

            await cleanupOTPs(pool);

            let otp;
            const isReviewer = REVIEW_NUMBERS.includes(normalizedPhone);
            if (isReviewer) {
                otp = STATIC_OTP;
                console.log(`🤖 Driver Reviewer Login detected for ${normalizedPhone}. Using static OTP: ${otp}`);
            } else {
                otp = await sendSMS(normalizedPhone);
            }

            const expires_at = new Date(Date.now() + 10 * 60 * 1000);

            // Delete any existing OTP for this phone+purpose to prevent duplicates
            await conn.query("DELETE FROM otp_verifications WHERE phone_number = ? AND purpose = ?", [normalizedPhone, 'driver_login']);
            await conn.query(
                "INSERT INTO otp_verifications (phone_number, otp_hash, expires_at, purpose) VALUES (?, ?, ?, ?)",
                [normalizedPhone, otp, expires_at, 'driver_login']
            );

            res.json({
                success: true,
                message: isReviewer ? "OTP generated for reviewer" : "OTP sent successfully",
                otp: isReviewer ? otp : undefined
            });
        } catch (err) {
            console.error("Driver Send OTP Error:", err);
            res.status(500).json({ success: false, message: "Failed to send OTP", error: err.message });
        } finally {
            if (conn) conn.release();
        }
    },

    driverVerifyOtp: async (req, res) => {
        const { phone, otp } = req.body;
        if (!phone || !otp) return res.status(400).json({ success: false, message: "Phone and OTP are required" });

        let conn,phoneLock;
        try {
            conn = await pool.getConnection();
            // Normalize input phone by removing any dashes
            const normalizedPhone = phone.replace(/-/g, '');

            // Verify OTP
            const [otpRows] = await conn.query(
                "SELECT * FROM otp_verifications WHERE phone_number = ? AND purpose = 'driver_login' AND verified = 0 AND expires_at > NOW()",
                [normalizedPhone]
            );

            if (otpRows.length === 0) {
                return res.status(400).json({ success: false, message: "Invalid or expired OTP" });
            }

            const otpData = otpRows[0];
            console.log(`🔑 Driver OTP Compare: received='${otp}' stored='${otpData.otp_hash}'`);
            const isMatch = otp.toString().trim() === otpData.otp_hash.toString().trim();

            if (!isMatch) {
                await conn.query("UPDATE otp_verifications SET attempts = attempts + 1 WHERE phone_number = ?", [normalizedPhone]);
                return res.status(400).json({ success: false, message: "Invalid OTP" });
            }

            // Resolve driver using phone in users table OR phone in drivers table
            const [userRowsForPhone] = await conn.query(
                "SELECT User_ID_Pk FROM users WHERE REPLACE(Mobile, '-', '') = ?",
                [normalizedPhone]
            );

            let driverRows = [];
            if (userRowsForPhone.length > 0) {
                const [rowsByUserId] = await conn.query(
                    "SELECT * FROM drivers WHERE User_ID_FK = ?",
                    [userRowsForPhone[0].User_ID_Pk]
                );
                driverRows = rowsByUserId;
            }

            if (driverRows.length === 0) {
                const [rowsByPhone] = await conn.query(
                    "SELECT * FROM drivers WHERE REPLACE(phone, '-', '') = ?",
                    [normalizedPhone]
                );
                driverRows = rowsByPhone;
            }

            if (driverRows.length === 0) return res.status(404).json({ success: false, message: "Driver details not found" });

            const driver = driverRows[0];

            phoneLock=await acquirePhoneLock(conn,normalizedPhone);
            await conn.beginTransaction();
            const [userRows]=await conn.query(`SELECT User_ID_Pk,Mobile,Role,AccountDeleted FROM users WHERE ${USER_PHONE_SQL} LIMIT 2 FOR UPDATE`,phoneArgs(normalizedPhone));
            if(userRows.length>1)throw Object.assign(new Error('Multiple accounts use this phone. Contact support.'),{status:409});
            let userId;
            if(userRows.length){const owner=userRows[0];if(Number(owner.AccountDeleted)||['admin','superadmin','employee'].includes(String(owner.Role).toLowerCase()))throw Object.assign(new Error('An active personal account is required.'),{status:403});if(driver.User_ID_FK&&Number(driver.User_ID_FK)!==Number(owner.User_ID_Pk))throw Object.assign(new Error('Driver account linkage needs review. Contact support.'),{status:409});userId=owner.User_ID_Pk;
            }else{
                if(driver.User_ID_FK)throw Object.assign(new Error('Driver account linkage needs review. Contact support.'),{status:409});
                const [created]=await conn.query('INSERT INTO users (User_Name,Email,Mobile,Role,Unique_ID) VALUES (?,?,?,?,?)',[driver.full_name,driver.email||'',normalizedPhone,'driver',crypto.randomBytes(16).toString('hex')]);userId=created.insertId;
            }
            if(Number(driver.User_ID_FK)!==Number(userId))await conn.query('UPDATE drivers SET User_ID_FK=? WHERE id=?',[userId,driver.id]);
            driver.User_ID_FK=userId;

            // Cleanup OTP
            await conn.query("DELETE FROM otp_verifications WHERE phone_number = ? AND purpose = 'driver_login'", [normalizedPhone]);

            await conn.commit();
            const token = jwt.sign(
                { userId, role: 'driver', phone: phone },
                process.env.JWT_SECRET || 'your_fallback_secret',
                { expiresIn: '3650d' } // 10 years lifetime session
            );

            res.json({
                success: true,
                message: "Driver logged in successfully",
                token,
                user: {
                    id: userId,
                    name: driver.full_name,
                    phone: driver.phone,
                    role: 'driver'
                },
                driver_profile: {
                    ...driver,
                    driver_code: formatDriverCode(driver.id),
                }
            });
        } catch (err) {
            if(conn)await conn.rollback().catch(()=>{});
            console.error("Driver Verify OTP Error:", err.code||err.message);
            res.status(err.status||500).json({success:false,message:err.status?err.message:"Verification failed"});
        } finally {
            if(conn){await releasePhoneLock(conn,phoneLock);conn.release();}
        }
    },

    forgotPassword: async (req, res) => {
        const { phone } = req.body;
        if (!phone) return res.status(400).json({ success: false, message: "Phone number is required" });

        let conn;
        try {
            conn = await pool.getConnection();
            const normalizedPhone = phone.replace(/-/g, '');
            const [rows] = await conn.query("SELECT User_ID_Pk FROM users WHERE REPLACE(Mobile, '-', '') = ? AND LOWER(TRIM(COALESCE(Role, ''))) NOT IN ('admin', 'superadmin', 'employee')", [normalizedPhone]);
            if (rows.length === 0) return res.status(404).json({ success: false, message: "User not found" });

            await cleanupOTPs(pool);
            const otp = await sendSMS(normalizedPhone);
            const expires_at = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

            // Delete any existing OTP for this phone+purpose to prevent duplicates
            await conn.query("DELETE FROM otp_verifications WHERE phone_number = ? AND purpose = ?", [normalizedPhone, 'forgot_password']);
            await conn.query(
                "INSERT INTO otp_verifications (phone_number, otp_hash, expires_at, purpose) VALUES (?, ?, ?, ?)",
                [normalizedPhone, otp, expires_at, 'forgot_password']
            );

            res.json({ success: true, message: "Reset OTP sent successfully" });
        } catch (err) {
            console.error("Forgot Password Error:", err);
            res.status(500).json({ success: false, message: "Error sending reset OTP", error: err.message });
        } finally {
            if (conn) conn.release();
        }
    },

    resetPassword: async (req, res) => {
        const { phone, otp, new_password, confirm_password } = req.body;

        if (!phone || !otp || !new_password || !confirm_password) {
            return res.status(400).json({ success: false, message: "Missing required fields" });
        }

        if (new_password !== confirm_password) {
            return res.status(400).json({ success: false, message: "Passwords do not match" });
        }

        let conn;
        try {
            conn = await pool.getConnection();
            const normalizedPhone = phone.replace(/-/g, '');
            const [rows] = await conn.query(
                "SELECT * FROM otp_verifications WHERE phone_number = ? AND purpose = 'forgot_password' AND verified = 0 AND expires_at > NOW()",
                [normalizedPhone]
            );

            if (rows.length === 0) return res.status(400).json({ success: false, message: "Invalid or expired OTP" });

            const otpData = rows[0];
            console.log(`🔑 Reset OTP Compare: received='${otp}' stored='${otpData.otp_hash}'`);
            const valid = otp.toString().trim() === otpData.otp_hash.toString().trim();
            if (!valid) {
                await conn.query("UPDATE otp_verifications SET attempts = attempts + 1 WHERE phone_number = ?", [normalizedPhone]);
                return res.status(400).json({ success: false, message: "Invalid OTP" });
            }

            const hashedPassword = await bcrypt.hash(new_password, 10);

            await conn.beginTransaction();
            // Update password
            await conn.query("UPDATE users SET Password = ? WHERE REPLACE(Mobile, '-', '') = ? AND LOWER(TRIM(COALESCE(Role, ''))) NOT IN ('admin', 'superadmin', 'employee')", [hashedPassword, normalizedPhone]);
            // Delete OTP
            await conn.query("DELETE FROM otp_verifications WHERE phone_number = ? AND purpose = 'forgot_password'", [normalizedPhone]);
            await conn.commit();

            res.json({ success: true, message: "Password reset successfully" });
        } catch (err) {
            if (conn) await conn.rollback();
            console.error("Reset Password Error:", err);
            res.status(500).json({ success: false, message: "Error resetting password", error: err.message });
        } finally {
            if (conn) conn.release();
        }
    }
};

module.exports = authController;
