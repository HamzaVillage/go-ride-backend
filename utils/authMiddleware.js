const jwt = require("jsonwebtoken");
const authMiddleware = (req, res, next) => {
  const token = req.headers["authorization"]?.split(" ")[1];
  if (!token)
    return res
      .status(401)
      .json({
        success: false,
        code: "TOKEN_MISSING",
        message: "Access denied. No token provided.",
      });
  if (!process.env.JWT_SECRET)
    return res
      .status(503)
      .json({
        success: false,
        code: "AUTH_UNAVAILABLE",
        message: "Authentication is temporarily unavailable.",
      });
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (error) {
    return res
      .status(401)
      .json({
        success: false,
        code:
          error.name === "TokenExpiredError"
            ? "TOKEN_EXPIRED"
            : "TOKEN_INVALID",
        message: "Invalid or expired token.",
        isTokenExpired: error.name === "TokenExpiredError",
      });
  }
  if (
    decoded.auth_type === "staff" ||
    ["admin", "superadmin", "employee"].includes(
      String(decoded.role || "").toLowerCase()
    )
  )
    return res
      .status(403)
      .json({
        success: false,
        message: "Employee sessions are restricted to the admin panel.",
      });
  req.user = decoded;
  next();
};
module.exports = authMiddleware;
