const test = require('node:test');
const assert = require('node:assert/strict');
const { createAdminCityToCityDrivers } = require('../services/adminCityToCityDrivers');
function fixture({ missingDocuments = false, currentStatus = 'pending', activeTrip = false, missingVehicleDocument = false } = {}) {
    const state = { queries: [], commits: 0, rollbacks: 0 };
    state.documents = ['photo','cnic_front','cnic_back','license', ...(!missingVehicleDocument ? ['vehicle_registration'] : [])].map((type,index)=>({id:index+1,document_type:type,vehicle_id:index===4?15:null}));
    const conn = { async beginTransaction() {}, async commit() { state.commits++; }, async rollback() { state.rollbacks++; }, release() {}, async query(sql,args) {
        state.queries.push({ sql,args });
        if (sql.includes('FROM employee WHERE')) return [[{ emp_id: 1, account_type:'superadmin', is_active:1,is_deleted:0 }]];
        if (sql.includes('SELECT home_city_id')) return [[{home_city_id:1}]];
        if (sql.includes('SELECT id,application_status')) return [[{ id: 12, application_status: currentStatus }]];
        if (sql.includes('FROM city_to_city_trips')) return [activeTrip ? [{ id: 9 }] : []];
        if (sql.includes('FROM city_to_city_vehicles')) return [[{ id: 15 }]];
        if (sql.includes('FROM city_to_city_driver_documents')) {
            if(sql.includes('vehicle_id <=>'))return [state.documents.filter(doc=>doc.document_type===args[1] && doc.vehicle_id===args[2])];
            return [missingDocuments ? [] : state.documents];
        }
        if (sql.startsWith('INSERT INTO city_to_city_driver_documents')) {state.documents.push({id:5,document_type:args[2],vehicle_id:args[1]});return [{insertId:5}];}
        if (sql.includes('FROM city_to_city_driver_services')) return [[{ id: 3 }]];
        return [{}];
    } };
    return { state, service: createAdminCityToCityDrivers({ getConnection: async () => conn }, {store:async()=>({storedPath:"admin-private:test.png",filePath:"/test.png"})}) };
}
test('approval requires full documents and changes only city-to-city profile, vehicle and services', async () => {
    const f = fixture();
    await f.service.review(12, 1, { status: 'approved', expected_status: 'pending' });
    assert.equal(f.state.commits, 1);
    assert.equal(f.state.queries.filter(q => q.sql.startsWith('UPDATE')).length, 4);
    assert.equal(f.state.queries.some(q => /UPDATE (drivers|users|ride_history)\b/.test(q.sql)), false);
    const missing = fixture({ missingDocuments: true });
    await assert.rejects(missing.service.review(12,1,{ status:'approved',expected_status:'pending' }), { status: 400 });
    assert.equal(missing.state.rollbacks, 1);
});
test('review rejects stale application status and active city-to-city trips', async () => {
    await assert.rejects(fixture({ currentStatus: 'rejected' }).service.review(12,1,{ status:'approved',expected_status:'pending' }), { status:409 });
    await assert.rejects(fixture({ activeTrip: true }).service.review(12,1,{ status:'approved',expected_status:'pending' }), { status:409 });
    await assert.rejects(fixture().service.review(12,1,{ status:'rejected',expected_status:'pending' }), { status:400 });
});

test('completing imported vehicle metadata preserves pending approval and reused documents', async () => {
    for (const originalType of ['Car','Bike']) {
    const queries=[];
    let committed=false;
    const conn={beginTransaction:async()=>{},commit:async()=>{committed=true;},rollback:async()=>{},release(){},async query(sql,args){
        queries.push({sql,args});
        if(sql.includes('FROM employee WHERE')) return [[{emp_id:1,account_type:'superadmin',is_active:1,is_deleted:0}]];
        if(sql.includes('SELECT * FROM city_to_city_drivers')) return [[{id:12,enrollment_source:'city_driver',application_status:'pending',source_snapshot:JSON.stringify({vehicle_type:originalType,model:'Corolla',registration_number:'ABC-123'}),easypaisa:null,jazzcash:null}]];
        if(sql.includes('FROM city WHERE')) return [[{ID_PK:1}]];
        if(sql.includes('FROM city_to_city_services')) return [[{id:1,code:'shared'}]];
        if(sql.includes('SELECT id FROM city_to_city_vehicles')) return [[]];
        if(sql.startsWith('INSERT INTO city_to_city_vehicles')) return [{insertId:15}];
        return [{}];
    }};
    const service=createAdminCityToCityDrivers({getConnection:async()=>conn});
    const result=await service.completeImported(12,1,{Name:'Test Driver',Cnic:'1234512345671',DOB:'1990-01-01',Home_City_ID:1,Address:'Test address',Vehicle_Type:'Sedan',Vehicle_Make:'Toyota',Vehicle_Model:'Corolla',Manufacture_Year:2020,Vehicle_Number:'ABC-123',Vehicle_Color:'White',Passenger_Capacity:4,Services:'["shared"]'});
    assert.equal(result.application_status,'pending');
    assert.equal(committed,true);
    assert.equal(queries.some(q=>q.sql.startsWith('UPDATE city_to_city_driver_documents SET vehicle_id=') && q.args[0]===15), originalType === 'Car');
    assert.ok(queries.some(q=>q.sql.includes("application_status='pending'") && q.sql.includes('is_online=0')));
    assert.equal(queries.some(q=>/^(UPDATE|INSERT INTO) (drivers|users|ride_history)\b/.test(q.sql)),false);
    assert.equal(queries.some(q=>q.sql.includes("approval_status='approved'")),false);
    }
});

function uploadFixture({ status = 'pending', vehicleOwned = true, currentId = null, denied = false, activeTrip = false, storeError = null } = {}) {
    const state = {queries:[], saved:0, commits:0, rollbacks:0, released:0};
    const conn = {beginTransaction:async()=>{},commit:async()=>{state.commits++;},rollback:async()=>{state.rollbacks++;},release(){state.released++;},async query(sql,args){
        state.queries.push({sql,args});
        if(sql.includes('FROM employee WHERE'))return [[{emp_id:1,account_type:denied?'employee':'superadmin',is_active:denied?0:1,is_deleted:0}]];
        if(sql.includes('SELECT id,application_status'))return [[{id:12,application_status:status}]];
        if(sql.includes('FROM city_to_city_trips'))return [activeTrip?[{id:1}]:[]];
        if(sql.includes('FROM city_to_city_vehicles'))return [vehicleOwned?[{id:15}]:[]];
        if(sql.includes('FROM city_to_city_driver_documents'))return [currentId?[{id:currentId}]:[]];
        if(sql.startsWith('INSERT INTO city_to_city_driver_documents'))return [{insertId:30}];
        return [{}];
    }};
    return {state, service:createAdminCityToCityDrivers({getConnection:async()=>conn},{store:async(file,type)=>{state.saved++;if(storeError)throw storeError;assert.equal(file.filename,'test.png');return {storedPath:'admin-private:test.png',filePath:'/test.png'};}})};
}
test('admin can add the missing fifth vehicle document to the correct vehicle without changing city-driver documents',async()=>{
    const f=uploadFixture();
    const result=await f.service.uploadDocument(12,1,'vehicle_registration',{vehicle_id:'15',expected_document_id:''},{filename:'test.png'});
    assert.equal(result.id,30);assert.equal(result.vehicle_id,15);assert.equal(result.review_status,'pending');
    assert.equal(f.state.commits,1);assert.equal(f.state.saved,1);assert.equal(f.state.released,1);
    const insert=f.state.queries.find(q=>q.sql.startsWith('INSERT INTO city_to_city_driver_documents'));
    assert.deepEqual(insert.args,[12,15,'vehicle_registration','admin-private:test.png']);
    assert.ok(f.state.queries.some(q=>q.sql.includes("application_status='pending'")&&q.sql.includes('is_online=0')));
    assert.equal(f.state.queries.some(q=>/^(UPDATE|INSERT INTO|DELETE FROM) (users|drivers)\b/.test(q.sql)),false);
});
test('identity document uploads have no vehicle and replacements preserve their prior revision',async()=>{
    const f=uploadFixture({currentId:10});
    await f.service.uploadDocument(12,1,'license',{expected_document_id:'10'},{filename:'test.png'});
    const insert=f.state.queries.find(q=>q.sql.startsWith('INSERT INTO city_to_city_driver_documents'));
    assert.deepEqual(insert.args,[12,null,'license','admin-private:test.png']);
    assert.equal(f.state.queries.some(q=>q.sql.startsWith('DELETE')),false);
});
test('stale uploads, other drivers vehicles, invalid types and approved profiles cannot be changed',async()=>{
    const cases=[
        [uploadFixture({currentId:10}),'license',{},409],
        [uploadFixture({vehicleOwned:false}),'vehicle_registration',{vehicle_id:15},400],
        [uploadFixture({status:'approved'}),'license',{},409],
        [uploadFixture({status:'suspended'}),'license',{},409],
        [uploadFixture({activeTrip:true}),'license',{},409],
        [uploadFixture(),'invalid',{},400],
        [uploadFixture(),'vehicle_registration',{},400],
    ];
    for(const [f,type,body,status] of cases){
        await assert.rejects(f.service.uploadDocument(12,1,type,body,{filename:'test.png'}),{status});
        assert.equal(f.state.saved,0);assert.equal(f.state.commits,0);
    }
});
test('upload rechecks administrator access and rolls back invalid file rejection',async()=>{
    const denied=uploadFixture({denied:true});
    await assert.rejects(denied.service.uploadDocument(12,1,'license',{},{}));
    assert.equal(denied.state.saved,0);assert.equal(denied.state.rollbacks,1);
    const invalid=uploadFixture({storeError:Object.assign(new Error('Unsupported file'),{status:415})});
    await assert.rejects(invalid.service.uploadDocument(12,1,'license',{}, {filename:'test.png'}),{status:415});
    assert.equal(invalid.state.commits,0);assert.equal(invalid.state.rollbacks,1);
});

test('adding the missing fifth document allows the existing approval validation to succeed',async()=>{
 const f=fixture({missingVehicleDocument:true});
 await assert.rejects(f.service.review(12,1,{status:'approved',expected_status:'pending'}),{status:400});
 assert.equal(f.state.documents.length,4);
 await f.service.uploadDocument(12,1,'vehicle_registration',{vehicle_id:15},{});
 assert.equal(f.state.documents.length,5);
 await f.service.review(12,1,{status:'approved',expected_status:'pending'});
 assert.equal(f.state.commits,2);
 assert.ok(f.state.queries.some(q=>q.sql.startsWith("UPDATE city_to_city_driver_documents SET review_status='approved'")));
});

test('approval identifies the exact missing document without changing the application',async()=>{
    const f=fixture({missingVehicleDocument:true});
    await assert.rejects(f.service.review(12,1,{status:'approved',expected_status:'pending'}),error=>{
        assert.equal(error.status,400);assert.match(error.message,/Vehicle registration \(vehicle 15\) \(missing\)/);return true;
    });
    assert.equal(f.state.commits,0);
});
test('approval names an expired document rather than claiming every document is missing',async()=>{
    const f=fixture();f.state.documents.find(doc=>doc.document_type==='license').expires_at='2000-01-01';
    await assert.rejects(f.service.review(12,1,{status:'approved',expected_status:'pending'}),error=>{
        assert.equal(error.status,400);assert.match(error.message,/Driving license \(expired\)/);assert.doesNotMatch(error.message,/CNIC/);return true;
    });
    assert.equal(f.state.commits,0);
});
