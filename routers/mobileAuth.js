const express = require("express"),
  jwt = require("jsonwebtoken"),
  axios = require("axios"),
  FormData = require("form-data");
const auth = require("../utils/authMiddleware");
const { resolveCityToCityIdentity } = require("../services/cityToCityIdentity");
const { createMobileAuth } = require("../services/mobileAuth");
const {
  createCityToCityDrivers,
  fail,
} = require("../services/cityToCityDrivers");
module.exports = function createMobileAuthRouter(pool) {
  const router = express.Router();
  const service = createMobileAuth({
    pool,
    sendOtp: async (phone) => {
      const form = new FormData();
      form.append("mobile", phone);
      const response = await axios.post(
        "https://nexuscodelab.com/calling/send_otp.php",
        form,
        { headers: form.getHeaders(), timeout: 10000 }
      );
      if (!response.data?.sent || !response.data?.opt)
        throw fail(502, "Unable to send verification code.");
      return response.data.opt;
    },
    signToken: (claims) => {
      if (!process.env.JWT_SECRET)
        throw fail(503, "Sign-in is temporarily unavailable.");
      return jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: "30d" });
    },
  });
  const refreshSessions = require('../services/mobileRefreshSessions').createMobileRefreshSessions({pool,issueSession:async(userId,mode)=>{
    try{return await service.session(userId,mode);}catch(error){
      if(error.status===404||error.account_deleted){error.status=401;error.code='REFRESH_INVALID';}
      throw error;
    }
  }});
  const handle = (action) => async (req, res) => {
    try {
      res.set("Cache-Control", "no-store, private");
      res.json({ success: true, ...(await action(req)) });
    } catch (e) {
      if (!e.status)
        console.error(
          "Mobile authentication failed:",
          e.code || "INTERNAL_ERROR"
        );
      res.status(e.status || 500).json({
        success: false,
        message: e.status
          ? e.message
          : "Unable to complete sign-in. Please try again.",
        account_deleted: e.account_deleted || undefined,
        code: e.status ? e.code : undefined,
      });
    }
  };
  router.post(
    "/mobile-login",
    handle((req) => service.send(req.body))
  );
  router.post(
    "/mobile-register",
    handle((req) => service.send(req.body, true))
  );
  router.post(
    "/mobile-verify-otp",
    handle(async(req) => {const result=await service.verify(req.body);return {...result,...await refreshSessions.create(result.user.id,result.active_mode)};})
  );
  router.post('/mobile-refresh', handle(req=>refreshSessions.refresh(req.body?.refresh_token,req.body?.mode)));
  router.post('/mobile-logout', handle(async req=>{await refreshSessions.revoke(req.body?.refresh_token);return {message:'Signed out.'};}));
  router.post('/mobile-session',auth,handle(async req=>{
    const identity=await resolveCityToCityIdentity(pool,req.user);
    const result=await service.session(identity.userId,req.body?.mode);
    return {token:result.token,...await refreshSessions.create(identity.userId,result.active_mode)};
  }));
  router.post(
    "/mobile-mode",
    auth,
    handle(async (req) => {
      const identity = await resolveCityToCityIdentity(pool, req.user);
      const result = await createCityToCityDrivers(pool).switchMode(
        identity.userId,
        req.body?.mode
      );
      return {
        data: result,
        ...(!result.needs_onboarding
          ? { session: await service.session(identity.userId, req.body.mode) }
          : {}),
      };
    })
  );
  return router;
};
