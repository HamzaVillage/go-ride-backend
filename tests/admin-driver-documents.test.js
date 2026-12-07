const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs/promises');const os=require('node:os');const path=require('node:path');
const {detectFile,readDocument,storeDocument,MAX_BYTES}=require('../services/adminDriverDocuments');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6b1EAAAAASUVORK5CYII=','base64');
async function fixture(t){const root=await fs.mkdtemp(path.join(os.tmpdir(),'goride-private-doc-test-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const locations={publicRoot:path.join(root,'public'),privateRoot:path.join(root,'private'),base:new URL('https://fixture.example/uploads/')};await fs.mkdir(locations.publicRoot);await fs.mkdir(locations.privateRoot);return locations;}
test('uploaded identity document is stored privately, photo follows existing public convention',async t=>{
    const locations=await fixture(t);const doc=await storeDocument({buffer:png},'cnic_front',{locations});assert.match(doc.storedPath,/^admin-private:/);assert.equal((await readDocument(doc.storedPath,{locations})).mime,'image/png');const photo=await storeDocument({buffer:png},'photo',{locations});assert.match(photo.storedPath,/^https:\/\/fixture.example\/uploads\//);assert.equal((await readDocument(photo.storedPath,{locations})).mime,'image/png');
});
test('content signature controls type; HTML and PDF photo uploads are rejected',async t=>{
    const locations=await fixture(t);assert.equal(detectFile(png).mime,'image/png');assert.throws(()=>detectFile(Buffer.from('<html>not an image</html>')),{status:415});await assert.rejects(storeDocument({buffer:Buffer.from('%PDF-1.7 test')},'photo',{locations}),{status:415});await assert.rejects(storeDocument({buffer:Buffer.alloc(MAX_BYTES+1)},'license',{locations}),{status:413});
});
test('remote document reads reject unrelated hosts, traversal, and redirects',async t=>{
    const locations=await fixture(t);let requests=0;const fetchImpl=async(_url,options)=>{requests++;assert.equal(options.redirect,'error');return {ok:false,status:302};};
    for(const source of ['https://untrusted.example/uploads/private.png','https://fixture.example/outside/private.png','../private.png'])await assert.rejects(readDocument(source,{locations,fetchImpl}));assert.equal(requests,0);await assert.rejects(readDocument('https://fixture.example/uploads/missing.png',{locations,fetchImpl}),{status:502});assert.equal(requests,1);
});
test('a symlink cannot reveal files outside the configured upload directory',async t=>{
    const locations=await fixture(t);const outside=path.join(path.dirname(locations.publicRoot),'outside.png');await fs.writeFile(outside,png);await fs.symlink(outside,path.join(locations.publicRoot,'link.png'));await assert.rejects(readDocument('link.png',{locations}),{status:403});
});

test('legacy URLs read migrated local storage without contacting the old host',async t=>{
    const locations=await fixture(t);locations.legacy=[{base:new URL('https://legacy.example/uploads/'),root:locations.publicRoot}];
    await fs.writeFile(path.join(locations.publicRoot,'photo.png'),png);
    const file=await readDocument('https://legacy.example/uploads/photo.png',{locations,fetchImpl:()=>assert.fail('No legacy network fetch')});
    assert.deepEqual(file.buffer,png);
    await assert.rejects(readDocument('https://legacy.example/uploads/missing.png',{locations,fetchImpl:()=>assert.fail('No legacy network fetch')}),{status:404});
});
test('old driver URLs and once-prefixed URLs resolve to the configured private legacy root',async t=>{
    const locations=await fixture(t);const legacy=path.join(path.dirname(locations.publicRoot),'legacy-drivers');await fs.mkdir(legacy);await fs.writeFile(path.join(legacy,'cnic.png'),png);
    locations.legacy=[{base:new URL('https://legacy.example/uploads/'),root:locations.publicRoot},{base:new URL('https://legacy.example/Drivers/uploads/'),root:legacy}];
    for(const source of ['https://legacy.example/Drivers/uploads/cnic.png','https://legacy.example/uploads/https://legacy.example/Drivers/uploads/cnic.png','https://legacy.example/uploads/https:/legacy.example/Drivers/uploads/cnic.png'])
        assert.deepEqual((await readDocument(source,{locations})).buffer,png);
});
test('nested URLs cannot bypass host, credentials, traversal or prefix restrictions',async t=>{
    const locations=await fixture(t);locations.legacy=[{base:new URL('https://legacy.example/uploads/'),root:locations.publicRoot}];
    const fetchImpl=()=>assert.fail('Untrusted URLs must not be fetched');
    for(const source of ['https://legacy.example/uploads/https:/evil.example/uploads/x.png','https://legacy.example:444/uploads/x.png','https://user:pass@legacy.example/uploads/x.png','https://legacy.example/uploads-evil/x.png','https://legacy.example/uploads/%2e%2e%2fsecret.png','https://legacy.example/uploads/https:/legacy.example/secret/x.png'])
        await assert.rejects(readDocument(source,{locations,fetchImpl}));
});
test('legacy storage symlinks cannot expose files outside the configured root',async t=>{
    const locations=await fixture(t);const legacy=path.join(path.dirname(locations.publicRoot),'legacy');await fs.mkdir(legacy);
    const outside=path.join(locations.privateRoot,'outside.png');await fs.writeFile(outside,png);await fs.symlink(outside,path.join(legacy,'link.png'));
    locations.legacy=[{base:new URL('https://legacy.example/uploads/'),root:legacy}];
    await assert.rejects(readDocument('https://legacy.example/uploads/link.png',{locations}),{status:403});
});
test('configured fallback finds old API uploads but cannot substitute missing private documents',async t=>{
    const locations=await fixture(t);const fallback=path.join(path.dirname(locations.publicRoot),'fallback');await fs.mkdir(fallback);locations.fallbackRoots=[fallback];
    await fs.writeFile(path.join(fallback,'old.png'),png);
    for(const source of ['old.png','https://fixture.example/uploads/old.png'])assert.deepEqual((await readDocument(source,{locations})).buffer,png);
    await fs.writeFile(path.join(fallback,'abc.png'),png);
    await assert.rejects(readDocument('admin-private:abc.png',{locations}),{status:404});
});
