const pool = require('../db/Connect_Db');
const pushNotificationService = require('../services/pushNotificationService');
const {createAdminNotificationAudiences} = require('../services/adminNotificationAudiences');
const service=createAdminNotificationAudiences(pool,{sendPush:pushNotificationService.sendPushToDevice});
function respond(action){return async(req,res)=>{try{res.json(await action(req));}catch(error){if(!error.status)console.error('Admin notification request failed:',error.code||'INTERNAL_ERROR');res.status(error.status||500).json({success:false,message:error.status?error.message:'Unable to process this notification request.'});}};}
module.exports={
    options:respond(async()=>({success:true,data:await service.options()})),
    preview:respond(async req=>({success:true,data:await service.preview(req.body)})),
    sendNotification:respond(req=>service.send(req.body)),
};
