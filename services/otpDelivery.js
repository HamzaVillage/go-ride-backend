const axios = require('axios');
const { randomInt } = require('node:crypto');

const ENDPOINT = 'https://api.veevotech.com/v3/sendsms';
const unavailable = (status, code) => Object.assign(
    new Error('Unable to send verification code. Please try again later.'), { status, code }
);

function internationalPhone(phone) {
    const value = String(phone || '').replace(/[\s()+-]/g, '');
    const national = value.startsWith('0092') ? value.slice(2) : value.startsWith('0') ? `92${value.slice(1)}` : value;
    if (!/^923\d{9}$/.test(national)) {
        throw Object.assign(new Error('Please provide a valid Pakistani mobile number.'), {status: 400, code: 'INVALID_PHONE'});
    }
    return `+${national}`;
}

function createOtpDelivery({ http = axios, env = process.env, generate = () => String(randomInt(100000, 1000000)) } = {}) {
    return async function sendOtp(phone) {
        const receivernum = internationalPhone(phone);
        const apikey = String(env.VEEVO_API_KEY || '').trim();
        if (!apikey) throw unavailable(503, 'OTP_PROVIDER_NOT_CONFIGURED');
        const otp = String(generate());
        if (!/^\d{6}$/.test(otp)) throw unavailable(503, 'OTP_GENERATION_FAILED');
        const body = {
            apikey,
            receivernum,
            sendernum: String(env.VEEVO_SENDER_ID || 'Default').trim() || 'Default',
            textmessage: `Your GoRide Pakistan verification code is ${otp}. Valid for 10 minutes. Do not share this code.`,
        };
        if (env.VEEVO_HEADER_ID?.trim()) body.header = env.VEEVO_HEADER_ID.trim();
        let response;
        try {
            response = await http.post(ENDPOINT, body, {
                headers: {'Content-Type': 'application/json'}, timeout: 10000,
                // Do not forward the API key through redirects or automatically resend OTPs.
                maxRedirects: 0,
            });
        } catch (_) {
            // Axios errors contain the request body (API key and OTP). Never propagate them.
            throw unavailable(502, 'OTP_PROVIDER_UNAVAILABLE');
        }
        if (response.data?.STATUS !== 'SUCCESSFUL' || !response.data?.MESSAGE_ID) {
            const filter = response.data?.ERROR_FILTER;
            const code = typeof filter === 'string' && /^[A-Z_]{1,64}$/.test(filter) ? `VEEVO_${filter}` : 'OTP_PROVIDER_REJECTED';
            throw unavailable(502, code);
        }
        // Acceptance is not a delivery receipt. Existing auth services persist and verify this OTP.
        return otp;
    };
}

const sendProviderOtp = createOtpDelivery();
async function sendOtp(phone) {
    const debug = require('../utils/localDebugRuntime').localDebug();
    if (!debug) return sendProviderOtp(phone);
    return debug.otp(phone);
}

module.exports = { createOtpDelivery, sendOtp, internationalPhone };
