const test = require('node:test');
const assert = require('node:assert/strict');
const {createOtpDelivery, internationalPhone} = require('../services/otpDelivery');

test('Pakistan phone formats normalize to the documented international format', () => {
    for (const phone of ['03001234567','0300-1234567','+923001234567','923001234567','00923001234567']) assert.equal(internationalPhone(phone),'+923001234567');
    for (const phone of ['', 'abc', '0300123','+12345678901']) assert.throws(()=>internationalPhone(phone));
});
test('JSON contract sends generated OTP, sender and optional header and returns exact code', async () => {
    const send=createOtpDelivery({env:{VEEVO_API_KEY:'test-secret',VEEVO_SENDER_ID:'GoRide',VEEVO_HEADER_ID:'approved'},generate:()=> '654321',http:{post:async(url,body,options)=>{
        assert.equal(url,'https://api.veevotech.com/v3/sendsms');
        assert.deepEqual(body,{apikey:'test-secret',receivernum:'+923001234567',sendernum:'GoRide',header:'approved',textmessage:'Your GoRide Pakistan verification code is 654321. Valid for 10 minutes. Do not share this code.'});
        assert.equal(options.timeout,10000);assert.equal(options.maxRedirects,0);
        assert.equal(options.headers['Content-Type'],'application/json');
        return {data:{STATUS:'SUCCESSFUL',MESSAGE_ID:'message-id'}};
    }}});
    assert.equal(await send('03001234567'),'654321');
});
test('default SMS and voice sender generate six-digit OTPs', async () => {
    for (const sender of [undefined,'VT-vOTP']) {
        const send=createOtpDelivery({env:{VEEVO_API_KEY:'test-secret',VEEVO_SENDER_ID:sender},http:{post:async(_url,body)=>{
            assert.equal(body.sendernum,sender || 'Default');assert.equal(body.header,undefined);
            assert.match(body.textmessage,/code is \d{6}\./);
            return {data:{STATUS:'SUCCESSFUL',MESSAGE_ID:'id'}};
        }}});
        assert.match(await send('03001234567'),/^[1-9]\d{5}$/);
    }
});
test('missing configuration and invalid numbers do not call provider', async () => {
    const send=createOtpDelivery({env:{},http:{post:()=>assert.fail('Unexpected network request')}});
    await assert.rejects(send('03001234567'),e=>e.status===503);
    await assert.rejects(send('invalid'),e=>e.status===400);
});
test('provider rejection and malformed success never return OTP or expose provider details', async () => {
    for (const data of [{STATUS:'ERROR',ERROR_FILTER:'LOW_BALANCE',ERROR_DESCRIPTION:'private details'},{STATUS:'SUCCESSFUL'},null]) {
        const send=createOtpDelivery({env:{VEEVO_API_KEY:'test-secret'},http:{post:async()=>({data})}});
        await assert.rejects(send('03001234567'),e=>{
            assert.equal(e.status,502);assert.doesNotMatch(e.message,/private details/);
            assert.equal(e.code,data?.ERROR_FILTER?'VEEVO_LOW_BALANCE':'OTP_PROVIDER_REJECTED');return true;
        });
    }
});
test('network failures never expose Axios request credentials and are not retried', async () => {
    let calls=0;
    const send=createOtpDelivery({env:{VEEVO_API_KEY:'test-secret'},http:{post:async()=>{
        calls++;throw Object.assign(new Error('test-secret'),{config:{data:'private OTP'}});
    }}});
    await assert.rejects(send('03001234567'),e=>{
        assert.equal(e.status,502);assert.equal(e.config,undefined);
        assert.doesNotMatch(e.message+JSON.stringify(e),/test-secret|private OTP/);return true;
    });
    assert.equal(calls,1);
});
