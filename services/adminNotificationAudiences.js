const fail = (status,message) => Object.assign(new Error(message),{status});
const positiveId = value => {
    if(!/^[1-9]\d*$/.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value)>2147483647)throw fail(400,'Choose a valid recipient or city ID.');
    return Number(value);
};
function validate(body={}) {
    if(!body || typeof body!=='object' || Array.isArray(body))throw fail(400,'Enter valid notification details.');
    const target=body.target,role=typeof body.role==='string'?body.role.toLowerCase():'';
    if(!['all','role','specific'].includes(target))throw fail(400,'Choose a valid notification target.');
    if(target==='role'&&!['rider','user','driver','city_to_city_driver'].includes(role))throw fail(400,'Choose riders, normal drivers, or city-to-city drivers.');
    if(typeof body.title!=='string'||!body.title.trim()||body.title.trim().length>100||typeof body.body!=='string'||!body.body.trim()||body.body.trim().length>500)throw fail(400,'Enter a title up to 100 characters and message up to 500 characters.');
    const cityId=body.cityId==null||body.cityId===''?null:positiveId(body.cityId);
    if(target==='specific'&&cityId)throw fail(400,'Choose either a specific recipient or a city audience.');
    if(body.isDriver!==undefined&&typeof body.isDriver!=='boolean')throw fail(400,'isDriver must be true or false.');
    const data=body.data??{};
    if(!data||typeof data!=='object'||Array.isArray(data)||Object.entries(data).some(([key,value])=>!key||!['string','number','boolean'].includes(typeof value)||(typeof value==='number'&&!Number.isFinite(value))))throw fail(400,'Custom data must contain primitive values only.');
    const normalized=Object.fromEntries(Object.entries(data).map(([key,value])=>[key,String(value)]));
    if(Buffer.byteLength(JSON.stringify(normalized))>3500)throw fail(400,'Custom data is too large.');
    return {target,role,cityId,userId:target==='specific'?positiveId(body.userId):null,isDriver:body.isDriver===true,title:body.title.trim(),body:body.body.trim(),data:normalized};
}
function createAdminNotificationAudiences(pool,{sendPush}={}) {
    async function recipients(input) {
        const conn=await pool.getConnection();
        try {
            let city=null;
            if(input.cityId){const [cities]=await conn.query('SELECT ID_PK AS id,City_Name AS name FROM city WHERE ID_PK=?',[input.cityId]);if(!cities.length)throw fail(400,'Select an existing city.');city=cities[0];}
            const selects=[],args=[];
            const userBase="COALESCE(u.AccountDeleted,0)=0 AND LOWER(TRIM(COALESCE(u.Role,''))) IN ('rider','user','customer','')";
            const personalOwner="COALESCE(u.AccountDeleted,0)=0 AND LOWER(TRIM(COALESCE(u.Role,''))) IN ('rider','user','customer','driver','')";
            function users(specific=false){
                selects.push(`SELECT CONVERT(u.fcm_token USING utf8mb4) COLLATE utf8mb4_bin AS fcm_token FROM users u WHERE ${userBase}${specific?' AND u.User_ID_Pk=?':''}${city?' AND LOWER(TRIM(u.City))=LOWER(TRIM(?))':''}`);
                if(specific)args.push(input.userId);if(city)args.push(city.name);
            }
            function drivers(specific=false){
                selects.push(`SELECT CONVERT(d.fcm_token USING utf8mb4) COLLATE utf8mb4_bin AS fcm_token FROM drivers d LEFT JOIN users u ON u.User_ID_Pk=d.User_ID_FK WHERE (u.User_ID_Pk IS NULL OR COALESCE(u.AccountDeleted,0)=0)${specific?' AND d.id=?':''}${city?' AND LOWER(TRIM(d.city))=LOWER(TRIM(?))':''}`);
                if(specific)args.push(input.userId);if(city)args.push(city.name);
            }
            function intercity(){
                selects.push(`SELECT CONVERT(COALESCE(NULLIF(TRIM(u.fcm_token),''),NULLIF(TRIM(d.fcm_token),'')) USING utf8mb4) COLLATE utf8mb4_bin AS fcm_token FROM city_to_city_drivers c JOIN users u ON u.User_ID_Pk=c.user_id LEFT JOIN drivers d ON d.id=c.source_driver_id WHERE ${personalOwner}${city?' AND c.home_city_id=?':''}`);
                if(city)args.push(city.id);
            }
            if(input.target==='specific'){if(input.isDriver)drivers(true);else users(true);}
            else if(input.target==='all'){users();drivers();intercity();}
            else if(input.role==='driver')drivers();else if(input.role==='city_to_city_driver')intercity();else users();
            const [rows]=await conn.query(`SELECT DISTINCT TRIM(audience.fcm_token) AS fcm_token FROM (${selects.join(' UNION ALL ')}) audience WHERE audience.fcm_token IS NOT NULL AND TRIM(audience.fcm_token)<>''`,args);
            return {city,tokens:[...new Set(rows.map(row=>row.fcm_token?.trim()).filter(Boolean))]};
        }finally{conn.release();}
    }
    return {
        async options(){const [cities]=await pool.query('SELECT ID_PK AS id,City_Name AS name FROM city ORDER BY City_Name,ID_PK');return {cities};},
        async preview(body){const input=validate(body),{tokens,city}=await recipients(input);return {target:input.target,role:input.role||null,city,deviceCount:tokens.length};},
        async send(body){
            const input=validate(body),{tokens,city}=await recipients(input);
            // Bound concurrent sends. Never retry a broadcast after delivery starts.
            let cursor=0;
            await Promise.all(Array.from({length:Math.min(20,tokens.length)},async()=>{while(cursor<tokens.length){const token=tokens[cursor++];await sendPush(token,input.title,input.body,input.data);}}));
            return {success:true,message:tokens.length?'Notification process completed.':'No valid FCM tokens found for the specified target.',target:input.target,city,deviceCount:tokens.length};
        },
    };
}
module.exports={createAdminNotificationAudiences,validate};
