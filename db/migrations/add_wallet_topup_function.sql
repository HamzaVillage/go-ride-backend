INSERT INTO employee_function (function_code, function_name)
SELECT '18', 'Wallet Top-up'
WHERE NOT EXISTS (SELECT 1 FROM employee_function WHERE function_code IN ('wallet_topups', '18'));
