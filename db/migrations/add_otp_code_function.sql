-- Add the screen to the role catalog without granting any role access.
INSERT INTO employee_function (function_code,function_name)
SELECT '17','OTP Code'
WHERE NOT EXISTS (SELECT 1 FROM employee_function WHERE function_code IN ('otp_codes','17'));
