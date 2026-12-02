const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const {createGeography} = require('../services/cityToCityGeography');
const from = {latitude: 24.86, longitude: 67}, to = {latitude: 24.9, longitude: 67.1};

test('backend fare verification uses Routes API and preserves road distance/duration units', async () => {
    const oldKey = process.env.GOOGLE_MAPS_API_KEY;
    process.env.GOOGLE_MAPS_API_KEY = 'test-key';
    const post = test.mock.method(axios, 'post', async (url, body, options) => {
        assert.equal(url, 'https://routes.googleapis.com/directions/v2:computeRoutes');
        assert.deepEqual(body.origin.location.latLng, from);
        assert.deepEqual(body.destination.location.latLng, to);
        assert.equal(options.headers['X-Goog-FieldMask'], 'routes.distanceMeters,routes.duration');
        return {data: {routes: [{distanceMeters: 8200, duration: '301s'}]}};
    });
    try {assert.deepEqual(await createGeography(null).route(from, to), {km: 8.2, minutes: 6});}
    finally {post.mock.restore(); if (oldKey === undefined) delete process.env.GOOGLE_MAPS_API_KEY; else process.env.GOOGLE_MAPS_API_KEY = oldKey;}
});

test('backend rejects missing routes rather than manufacturing a fare distance', async () => {
    const oldKey = process.env.GOOGLE_MAPS_API_KEY;
    process.env.GOOGLE_MAPS_API_KEY = 'test-key';
    const post = test.mock.method(axios, 'post', async () => ({data: {routes: []}}));
    try {await assert.rejects(createGeography(null).route(from, to), /Unable to calculate/);}
    finally {post.mock.restore(); if (oldKey === undefined) delete process.env.GOOGLE_MAPS_API_KEY; else process.env.GOOGLE_MAPS_API_KEY = oldKey;}
});
