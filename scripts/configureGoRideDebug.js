const fs = require('node:fs/promises');
const path = require('node:path');
const bcrypt = require('bcryptjs');
const { people } = require('./foodLocalFixtures');

const debugAccounts = Object.freeze({
    customerPhone: '03000000001',
    bikePhone: '03000000002',
    otp: '246810',
    staffEmail: 'admin@goride.local',
    staffPassword: 'GoRideLocal2026!',
});
const migrations = [
    'add_employee_access.sql',
    'add_admin_operations.sql',
    'add_admin_settings.sql',
    'add_city_to_city.sql',
    'add_city_to_city_onboarding.sql',
    'add_city_to_city_dispatch.sql',
    'add_city_to_city_wallet.sql',
    'add_mobile_last_active_mode.sql',
    'add_mobile_refresh_sessions.sql',
    'add_ride_chat.sql',
    'add_ride_calls.sql',
    'add_ride_search_categories.sql',
];

async function configureGoRideDebug(pool) {
    for (const file of migrations) {
        try {
            await pool.query(await fs.readFile(path.join(__dirname, '../db/migrations', file), 'utf8'));
        } catch (error) {
            throw new Error('Local migration ' + file + ': ' + error.message, { cause: error });
        }
    }
    const configColumns = [
        'Allow_Generate_Invoice', 'Debug_Qry', 'Absent_Late_Early', 'Gross_Salary', 'Loan_Installment', 'Advanced',
        'Basic_Pay_Per', 'House_Rent_Per', 'Utility_Per', 'Medical_Per', 'Company_ID_Fk',
        'this_Level', 'File_Extention', 'Student', 'Staff', 'Customer', 'Supplier', 'Bank1', 'Cash', 'Inventory_Items',
        'Gen_Inv_Start_Date', 'Gen_Inv_End_Date', 'Trans_Date', 'Attendence_Date_Start', 'Attendence_Date_End',
        'Payroll_Date', 'Inventory_Date',
    ];
    const defaults = [...Array(11).fill(0), ...Array(9).fill(''), ...Array(7).fill('2026-01-01')];
    await pool.query(`INSERT IGNORE INTO sysconfigsetup
        (SCS_ID_Pk,ride_service,food_delivery_service,city_to_city_service,${configColumns.join(',')})
        VALUES (1,1,1,1,${defaults.map(() => '?').join(',')})`, defaults);
    await pool.execute("UPDATE users SET Mobile=?,Role='rider' WHERE User_ID_Pk=?", [debugAccounts.customerPhone, people.customer]);
    await pool.execute("UPDATE users SET Mobile=?,Role='driver' WHERE User_ID_Pk=?", [debugAccounts.bikePhone, people.bike]);
    await pool.execute('UPDATE drivers SET phone=? WHERE id=? AND User_ID_FK=?', [debugAccounts.bikePhone, people.bike, people.bike]);
    const hash = await bcrypt.hash(debugAccounts.staffPassword, 10);
    await pool.execute(`INSERT IGNORE INTO employee (name,email,phone,password_hash,account_type) VALUES
        ('Local GoRide Admin',?, '03000000003',?, 'superadmin')`, [debugAccounts.staffEmail, hash]);
}

module.exports = { configureGoRideDebug, debugAccounts };
