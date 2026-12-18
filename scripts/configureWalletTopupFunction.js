const fs = require('node:fs/promises');
const path = require('node:path');
async function configure(pool, {apply=false}={}) {
    if (!apply) return {read_only:true,message:'Use --apply to add Wallet Top-up to the employee function catalog. No role permissions are granted.'};
    const sql = await fs.readFile(path.join(__dirname,'../db/migrations/add_wallet_topup_function.sql'),'utf8');
    await pool.query(sql);
    return {ready:true,permissions_auto_granted:false};
}
if(require.main===module){
    if(!process.argv.includes('--apply'))configure(null).then(console.log);
    else {const pool=require('../db/Connect_Db');configure(pool,{apply:true}).then(console.log).catch(error=>{console.error(error.code||error.message);process.exitCode=1;}).finally(()=>pool.end());}
}
module.exports={configure};
