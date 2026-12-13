const crypto = require('node:crypto');
const { fail } = require('./employeeAccess');
const offers = require('./offers');
const {
    loadFarePolicy,
    calculateEstimatedFare,
    scheduleStatus
} = require('./farePolicy');
const { includedPlatformFee } = require('./platformFee');
const {
    rideCategories,
    category,
    searchFamily,
    snapshotRide
} = require('./rideCategoryModel');
const {
    getSearchState,
    getSearchConfig,
    SEARCH_DURATION_SECONDS,
    SEARCH_SELECTION_GRACE_SECONDS
} = require('./driverDispatch');
const money = (value) =>
    Math.round((Number(value) + Number.EPSILON) * 100) / 100;
function createRideCategoryService({
    pool,
    now = Date.now,
    secret = () => process.env.JWT_SECRET,
    route = (from, to) =>
        require('./cityToCityGeography').createGeography(null).route(from, to)
}) {
    const key = () => {
        const value = secret();
        if (!value)
            throw fail(503, 'Category quotes are temporarily unavailable.');
        return value;
    };
    const sign = (data) => {
        const body = Buffer.from(JSON.stringify(data)).toString('base64url');
        return `${body}.${crypto
            .createHmac('sha256', key())
            .update(`ride-category:${body}`)
            .digest('base64url')}`;
    };
    const decode = (token) => {
        if (typeof token !== 'string' || token.length > 8192)
            throw fail(400, 'Choose a current category quote.');
        const [body, signature, extra] = token.split('.');
        const expected = crypto
            .createHmac('sha256', key())
            .update(`ride-category:${body}`)
            .digest('base64url');
        const receivedSignature = Buffer.from(signature || ''),
            expectedSignature = Buffer.from(expected);
        if (
            extra ||
            receivedSignature.length !== expectedSignature.length ||
            !crypto.timingSafeEqual(receivedSignature, expectedSignature)
        )
            throw fail(400, 'Invalid category quote.');
        let value;
        try {
            value = JSON.parse(Buffer.from(body, 'base64url').toString());
        } catch {
            throw fail(400, 'Invalid category quote.');
        }
        if (!Number.isFinite(value.expires_at) || value.expires_at <= now())
            throw fail(409, 'Your category quote expired. Refresh the prices.');
        return value;
    };
    async function owned(conn, userId, rideId, lock = false) {
        if (
            !/^\d+$/.test(String(rideId)) ||
            !Number.isSafeInteger(Number(rideId)) ||
            Number(rideId) <= 0
        )
            throw fail(400, 'Invalid ride.');
        const [[ride]] = await conn.query(
            `SELECT *, User_ID_FK AS User_ID_Fk, TIMESTAMPDIFF(SECOND,CreatedAt,NOW()) AS Search_Age_Seconds FROM ride_history WHERE Ride_ID_Pk=?${
                lock ? ' FOR UPDATE' : ''
            }`,
            [rideId]
        );
        if (!ride || String(ride.User_ID_Fk) !== String(userId))
            throw fail(404, 'Ride not found.');
        if (ride.Ride_Status !== 'Requested' || ride.Driver_ID_Fk != null)
            throw fail(409, 'This ride is no longer searching.');
        return ride;
    }
    async function preview(
        conn,
        ride,
        rate,
        verifiedRoute,
        policy,
        previewPromotion
    ) {
        const schedule = scheduleStatus(policy, new Date(now()));
        const fare = calculateEstimatedFare(
            rate,
            verifiedRoute.km,
            verifiedRoute.minutes,
            schedule.isPeak,
            schedule.isNight,
            0,
            policy
        );
        if (
            !Number.isFinite(fare.total_fare) ||
            fare.total_fare <= 0 ||
            fare.total_fare > 999999.99
        )
            throw fail(503, 'Invalid configured category fare.');
        const promotion = previewPromotion(fare.total_fare);
        const fee = includedPlatformFee(rate, fare.total_fare);
        const snapshot = snapshotRide({
            Vehicle_Type: rate.Vehicle_Type,
            Distance: verifiedRoute.km,
            Duration: verifiedRoute.minutes,
            Fare: fare.total_fare,
            Customer_Payable: promotion.customer_payable,
            Rider_Discount: promotion.discount_amount,
            Base_Fare: fare.base_fare,
            Per_Km_Rate: rate.Per_Km_Rate,
            Night_Charge: fare.night_charge,
            Peak_Hour_Surcharge: fare.peak_hour_surcharge,
            Waiting_Charges: fare.waiting_charges,
            Is_Peak_Hour: schedule.isPeak ? 1 : 0,
            Is_Night_Ride: schedule.isNight ? 1 : 0,
            Fee_Percentage: fee.percentage,
            Organization_Fee: fee.fee
        });
        return rideCategories({ Search_Categories: [snapshot] })[0];
    }
    async function searchRates(conn, ride) {
        const [[base]] = await conn.query(
            'SELECT Search_Family FROM vehicle_fare_rate WHERE LOWER(TRIM(Vehicle_Type))=? LIMIT 1',
            [category(rideCategories(ride)[0].vehicle_type)]
        );
        if (
            String(base?.Search_Family || '')
                .trim()
                .toLowerCase() !== 'car'
        )
            return [];
        const [rates] = await conn.query(
            "SELECT * FROM vehicle_fare_rate WHERE Is_Active=1 AND Search_Family IN ('car','bike','rickshaw') ORDER BY Base_Fare, Rate_ID_Pk"
        );
        return rates;
    }
    const release = async (conn, open) => {
        if (!conn) return;
        if (open) {
            try {
                await conn.rollback();
            } catch {
                conn.destroy();
                return;
            }
        }
        conn.release();
    };
    return {
        async list(userId, rideId) {
            let conn;
            try {
                conn = await pool.getConnection();
                const ride = await owned(conn, userId, rideId);
                const search = getSearchState(
                    ride,
                    await getSearchConfig(conn)
                );
                const age = Number(ride.Search_Age_Seconds);
                const nextPrompt = Number(ride.Search_Next_Prompt_Seconds || SEARCH_DURATION_SECONDS);
                const hasAlternativeFamily = rideCategories(ride).some(item => searchFamily(item.vehicle_type) !== 'car');
                const familyWindowOpen = searchFamily(ride.Vehicle_Type) === 'car' &&
                    age < nextPrompt + SEARCH_SELECTION_GRACE_SECONDS &&
                    (age < nextPrompt || search.expansion_available || hasAlternativeFamily);
                if (!familyWindowOpen)
                    throw fail(409, 'This search is no longer accepting additional categories.');
                const selected = rideCategories(ride);
                if (selected.length >= 100)
                    return {
                        categories: [],
                        selected_categories: selected,
                        search
                    };
                let rates = (await searchRates(conn, ride)).filter(
                    (rate) =>
                        ((age < nextPrompt && !hasAlternativeFamily)
                            ? String(rate.Search_Family || '').toLowerCase() === 'car'
                            : String(rate.Search_Family || '').toLowerCase() !== 'car') &&
                        !selected.some(
                            (value) =>
                                value.vehicle_type ===
                                category(rate.Vehicle_Type)
                        )
                );
                if (!rates.length)
                    return {
                        categories: [],
                        selected_categories: selected,
                        search
                    };
                // Verify the actual stored endpoints once; never price added categories
                // from a client-supplied distance, duration, fare or surcharge.
                // Do not occupy a DB connection during the external routing request.
                conn.release();
                conn = null;
                const verified = await route(
                    {
                        latitude: Number(ride.Pickup_Lat),
                        longitude: Number(ride.Pickup_Lng)
                    },
                    {
                        latitude: Number(ride.Drop_Lat),
                        longitude: Number(ride.Drop_Lng)
                    }
                );
                if (
                    !Number.isFinite(verified.km) ||
                    verified.km < 0 ||
                    !Number.isFinite(verified.minutes) ||
                    verified.minutes < 0
                )
                    throw fail(503, 'Unable to verify route pricing.');
                conn = await pool.getConnection();
                const fresh = await owned(conn, userId, rideId);
                if (
                    Number(fresh.Search_Revision || 0) !==
                    Number(ride.Search_Revision || 0)
                )
                    throw fail(
                        409,
                        'Your search changed. Refresh the category list.'
                    );
                const freshAge = Number(fresh.Search_Age_Seconds);
                const freshPrompt = Number(fresh.Search_Next_Prompt_Seconds || SEARCH_DURATION_SECONDS);
                const freshHasAlternative = rideCategories(fresh).some(item => searchFamily(item.vehicle_type) !== 'car');
                rates = (await searchRates(conn, fresh)).filter(
                    (rate) =>
                        ((freshAge < freshPrompt && !freshHasAlternative)
                            ? String(rate.Search_Family || '').toLowerCase() === 'car'
                            : String(rate.Search_Family || '').toLowerCase() !== 'car') &&
                        !selected.some(
                            (value) =>
                                value.vehicle_type ===
                                category(rate.Vehicle_Type)
                        )
                );
                const policy = await loadFarePolicy(conn);
                const previewPromotion = await offers.riderFarePreview(
                    conn,
                    fresh
                );
                const categories = [];
                for (const rate of rates) {
                    if (verified.km > Number(rate.Maximum_Distance ?? 9999.99))
                        continue;
                    const snapshot = await preview(
                        conn,
                        fresh,
                        rate,
                        verified,
                        policy,
                        previewPromotion
                    );
                    const expires_at = now() + 120000;
                    categories.push({
                        ...snapshot,
                        expires_at,
                        quote: sign({
                            ride_id: Number(rideId),
                            user_id: String(userId),
                            revision: Number(ride.Search_Revision || 0),
                            snapshot,
                            route: verified,
                            expires_at
                        })
                    });
                }
                return { categories, selected_categories: selected, search };
            } finally {
                conn?.release();
            }
        },
        async add(userId, rideId, token) {
            const quote = decode(token);
            if (
                String(quote.user_id) !== String(userId) ||
                Number(quote.ride_id) !== Number(rideId)
            )
                throw fail(403, 'This quote belongs to another ride.');
            let conn,
                open = false;
            try {
                conn = await pool.getConnection();
                await conn.beginTransaction();
                open = true;
                const ride = await owned(conn, userId, rideId, true);
                const age = Number(ride.Search_Age_Seconds);
                const nextPrompt = Number(ride.Search_Next_Prompt_Seconds || SEARCH_DURATION_SECONDS);
                if (searchFamily(ride.Vehicle_Type) === 'car' && age >= nextPrompt + SEARCH_SELECTION_GRACE_SECONDS)
                    throw fail(409, 'The one-minute category selection time has ended.');
                const selected = rideCategories(ride);
                if (
                    selected.some(
                        (value) =>
                            value.vehicle_type === quote.snapshot.vehicle_type
                    )
                ) {
                    await conn.commit();
                    open = false;
                    return { ride, already_added: true };
                }
                if (selected.length >= 100)
                    throw fail(
                        409,
                        'All supported search categories have already been selected.'
                    );
                if (
                    Number(ride.Search_Revision || 0) !== quote.revision
                )
                    throw fail(
                        409,
                        'Your search changed. Refresh the category list.'
                    );
                const rate = (await searchRates(conn, ride)).find(
                    (value) =>
                        category(value.Vehicle_Type) ===
                        quote.snapshot.vehicle_type
                );
                const hasAlternativeFamily = selected.some(item => searchFamily(item.vehicle_type) !== 'car');
                if (searchFamily(ride.Vehicle_Type) === 'car' &&
                    ((age < nextPrompt && !hasAlternativeFamily && String(rate?.Search_Family || '').toLowerCase() !== 'car') ||
                     ((age >= nextPrompt || hasAlternativeFamily) && String(rate?.Search_Family || '').toLowerCase() === 'car')))
                    throw fail(409, 'Choose a category from the current search stage.');
                if (
                    !rate ||
                    quote.route.km > Number(rate.Maximum_Distance ?? 9999.99)
                )
                    throw fail(409, 'This category is no longer available.');
                const snapshot = await preview(
                    conn,
                    ride,
                    rate,
                    quote.route,
                    await loadFarePolicy(conn),
                    await offers.riderFarePreview(conn, ride)
                );
                if (JSON.stringify(snapshot) !== JSON.stringify(quote.snapshot))
                    throw fail(
                        409,
                        'The category fare changed. Review the updated price.'
                    );
                selected.push(snapshot);
                // Every accepted category restarts the server-side 3-minute
                // search window; the grace minute starts after this deadline.
                const deadline = age + SEARCH_DURATION_SECONDS;
                await conn.query(
                    'UPDATE ride_history SET Search_Categories=?,Search_Next_Prompt_Seconds=?,Search_Revision=Search_Revision+1 WHERE Ride_ID_Pk=?',
                    [JSON.stringify(selected), deadline, rideId]
                );
                await conn.commit();
                open = false;
                return {
                    ride: {
                        ...ride,
                        Search_Categories: selected,
                        Search_Next_Prompt_Seconds: deadline,
                        Search_Revision: quote.revision + 1
                    },
                    already_added: false
                };
            } finally {
                await release(conn, open);
            }
        },
        async continue(userId, rideId, expectedRevision) {
            if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
                throw fail(400, 'Refresh your search before continuing.');
            let conn,
                open = false;
            try {
                conn = await pool.getConnection();
                await conn.beginTransaction();
                open = true;
                const ride = await owned(conn, userId, rideId, true);
                const search = getSearchState(
                    ride,
                    await getSearchConfig(conn)
                );
                if (
                    search.expansion_available &&
                    expectedRevision === Number(ride.Search_Revision || 0)
                ) {
                    // Continuing does not extend the server-enforced selection deadline.
                    const deadline = Number(ride.Search_Next_Prompt_Seconds || 180);
                    await conn.query(
                        'UPDATE ride_history SET Search_Next_Prompt_Seconds=?,Search_Revision=Search_Revision+1 WHERE Ride_ID_Pk=?',
                        [deadline, rideId]
                    );
                    Object.assign(ride, {
                        Search_Next_Prompt_Seconds: deadline,
                        Search_Revision: Number(ride.Search_Revision || 0) + 1
                    });
                }
                await conn.commit();
                open = false;
                return { ride };
            } finally {
                await release(conn, open);
            }
        }
    };
}
module.exports = { createRideCategoryService };
