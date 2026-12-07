const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const {fail} = require('./adminDriverProfiles');
const MAX_BYTES=8*1024*1024;
function detectFile(buffer){
    if(buffer.length>=8&&buffer.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return {mime:'image/png',ext:'.png'};
    if(buffer.length>=3&&buffer[0]===255&&buffer[1]===216&&buffer[2]===255)return {mime:'image/jpeg',ext:'.jpg'};
    if(buffer.length>=12&&buffer.toString('ascii',0,4)==='RIFF'&&buffer.toString('ascii',8,12)==='WEBP')return {mime:'image/webp',ext:'.webp'};
    if(buffer.length>=12&&buffer.toString('ascii',4,8)==='ftyp'&&['avif','avis'].includes(buffer.toString('ascii',8,12)))return {mime:'image/avif',ext:'.avif'};
    if(buffer.toString('ascii',0,5)==='%PDF-')return {mime:'application/pdf',ext:'.pdf'};
    throw fail(415,'Use a JPEG, PNG, WebP, AVIF image, or PDF document.');
}
const inside=(root,file)=>file.startsWith(`${path.resolve(root)}${path.sep}`);
function roots(){
    let legacy=[],fallbackRoots=[];
    try {
        legacy=JSON.parse(process.env.DOCUMENT_LEGACY_LOCATIONS||'[]').map(item=>({base:new URL(item.baseUrl),root:path.resolve(item.root)}));
        fallbackRoots=JSON.parse(process.env.DOCUMENT_FALLBACK_ROOTS||'[]').map(root=>path.resolve(root));
    } catch {throw fail(503,'Document storage configuration is invalid.');}
    return {publicRoot:path.resolve(process.env.UPLOAD_DIR||path.join(__dirname,'../uploads')),privateRoot:path.resolve(process.env.ADMIN_DRIVER_DOCUMENT_DIR||path.join(__dirname,'../private_uploads/driver-documents')),base:new URL((process.env.BASE_UPLOAD_URL||'https://kinetworksportal.com/uploads/').replace(/\/?$/,'/')),legacy,fallbackRoots};
}
async function readBoundedFile(file){const handle=await fs.open(file,'r');try{const stat=await handle.stat();if(!stat.isFile()||stat.size>MAX_BYTES)throw fail(413,'Document is too large to preview.');return await handle.readFile();}finally{await handle.close();}}
function documentLocation(source,locations){
    const publicLocation={base:locations.base,root:locations.publicRoot,current:true};
    const mappings=[publicLocation,...(locations.legacy||[])];
    const safeRelative=relative=>{
        if(!relative||relative.split(/[\\/]/).some(part=>part==='..'||part==='.')||relative.includes('\0'))throw fail(404,'Document is unavailable.');
        return relative;
    };
    function fromUrl(value,unwrap=true){
        let url,pathname;
        try{url=new URL(value);pathname=decodeURIComponent(url.pathname);}catch{throw fail(404,'Document is unavailable.');}
        if(url.username||url.password||pathname.includes('\\'))throw fail(403,'This document location is not permitted.');
        // Prefer the most specific configured path. Legacy URLs are aliases for
        // local migrated files, never permission to fetch the old remote host.
        const mapping=mappings.filter(item=>url.origin===item.base.origin&&pathname.startsWith(decodeURIComponent(item.base.pathname).replace(/\/?$/,'/')))
            .sort((a,b)=>b.base.pathname.length-a.base.pathname.length)[0];
        if(!mapping)throw fail(403,'This document location is not permitted.');
        const basePath=decodeURIComponent(mapping.base.pathname).replace(/\/?$/,'/');
        const relative=pathname.slice(basePath.length);
        // Older PHP profiles occasionally prefixed an already-complete URL.
        // Unwrap once, then require the inner URL to match the same allowlist.
        if(unwrap&&/^https?:\/{1,2}/i.test(relative))return fromUrl(relative.replace(/^(https?:)\/(?!\/)/i,'$1//'),false);
        safeRelative(relative);
        return {root:mapping.root,relative,remote:mapping.current?url:null};
    }
    if(typeof source!=='string'||!source)throw fail(404,'Document is unavailable.');
    if(source.startsWith('admin-private:')){
        const name=source.slice('admin-private:'.length);
        if(!/^[a-f0-9-]+\.(png|jpg|webp|avif|pdf)$/.test(name))throw fail(404,'Document is unavailable.');
        return {root:locations.privateRoot,relative:name,private:true};
    }
    if(/^https?:\/\//i.test(source))return fromUrl(source);
    if(path.isAbsolute(source)&&inside(locations.publicRoot,path.resolve(source)))return {root:locations.publicRoot,relative:path.relative(locations.publicRoot,source)};
    const relative=safeRelative(source.replace(/^\/?uploads\//,''));
    return {root:locations.publicRoot,relative,remote:new URL(relative.split('/').map(encodeURIComponent).join('/'),locations.base)};
}
async function readDocument(source,{fetchImpl=fetch,locations=roots()}={}){
    const location=documentLocation(source,locations);
    const roots=[location.root,...(!location.private&&path.resolve(location.root)===path.resolve(locations.publicRoot)?locations.fallbackRoots||[]:[])];
    let buffer;
    for(const root of roots){
        const local=path.resolve(root,location.relative);
        if(!inside(root,local))throw fail(404,'Document is unavailable.');
        try {
            const real=await fs.realpath(local),realRoot=await fs.realpath(root);
            if(!inside(realRoot,real))throw fail(403,'This document location is not permitted.');
            buffer=await readBoundedFile(real);break;
        } catch(error){if(error.code!=='ENOENT')throw error;}
    }
    if(!buffer){
        if(!location.remote)throw fail(404,'Document file is unavailable.');
        let response;try{response=await fetchImpl(location.remote,{signal:AbortSignal.timeout(15000),redirect:'error'});}catch{throw fail(502,'Unable to load this document from storage.');}
        if(!response.ok)throw fail(response.status===404?404:502,'Document file is unavailable.');
        if(Number(response.headers.get('content-length'))>MAX_BYTES){await response.body?.cancel();throw fail(413,'Document is too large to preview.');}
        const parts=[];let size=0;for await(const part of response.body){size+=part.length;if(size>MAX_BYTES)throw fail(413,'Document is too large to preview.');parts.push(Buffer.from(part));}buffer=Buffer.concat(parts);
    }
    return {buffer,...detectFile(buffer)};
}
async function storeDocument(file,key,{locations=roots()}={}){
    if(!file?.buffer?.length)throw fail(400,'Choose a document file.');if(file.buffer.length>MAX_BYTES)throw fail(413,'Maximum document size is 8 MB.');
    const type=detectFile(file.buffer);if(key==='photo'&&!type.mime.startsWith('image/'))throw fail(415,'The driver photo must be an image.');
    const name=`${crypto.randomUUID()}${type.ext}`;
    // Identity documents are kept outside the public /uploads directory.
    const root=key==='photo'?locations.publicRoot:locations.privateRoot;
    await fs.mkdir(root,{recursive:true,mode:0o700});const filePath=path.join(root,name);await fs.writeFile(filePath,file.buffer,{flag:'wx',mode:0o600});
    return {storedPath:key==='photo'?new URL(name,locations.base).href:`admin-private:${name}`,filePath};
}
module.exports={MAX_BYTES,detectFile,readDocument,storeDocument};
