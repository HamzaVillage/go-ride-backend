const category = (value) =>
    String(value || '')
        .trim()
        .toLowerCase();
function searchFamily(value) {
    const configured = value && typeof value === 'object'
        ? value.search_family || value.Search_Family
        : null;
    if (configured) return category(configured);
    const type = category(value);
    if (type.includes('rickshaw') || type === 'auto') return 'rickshaw';
    if (type.includes('bike') || type.includes('cycle')) return 'bike';
    if (type === 'car' || ['mini', 'ac', 'premium'].includes(type.replace(/^ride\s+/, ''))) return 'car';
    return 'other';
}
const money = (value) =>
    Math.round((Number(value) + Number.EPSILON) * 100) / 100;
// Preferences are ordered: an AC driver sees the AC offer when a request
// searches both categories, and the Mini offer when Mini alone is selected.
function driverRideCategories(vehicleType) {
    const type = category(vehicleType);
    return type === 'ac' ? ['ac', 'mini'] : [type];
}
function eligibleDriverCategories(rideType) {
    const type = category(rideType);
    return type === 'mini' ? ['mini', 'ac'] : [type];
}
function driverCategoryRide(ride, vehicleType) {
    for (const type of driverRideCategories(vehicleType)) {
        const offer = categoryRide(ride, type);
        if (offer) return offer;
    }
    return null;
}
function snapshotRide(ride) {
    return {
        vehicle_type: category(ride.Vehicle_Type),
        search_family: searchFamily(ride),
        label: ride.Vehicle_Type,
        distance: Number(ride.Distance || 0),
        duration: Number(ride.Duration || 0),
        fare: Number(ride.Fare),
        customer_payable: Number(ride.Customer_Payable ?? ride.Fare),
        discount_amount: Number(ride.Rider_Discount || 0),
        base_fare: Number(ride.Base_Fare || 0),
        per_km_rate: Number(ride.Per_Km_Rate || 0),
        night_charge: Number(ride.Night_Charge || 0),
        peak_hour_surcharge: Number(ride.Peak_Hour_Surcharge || 0),
        waiting_charges: Number(ride.Waiting_Charges || 0),
        is_peak_hour: Number(ride.Is_Peak_Hour) === 1,
        is_night_ride: Number(ride.Is_Night_Ride) === 1,
        fee_percentage: Number(ride.Fee_Percentage || 0),
        organization_fee: Number(ride.Organization_Fee || 0)
    };
}
function rideCategories(ride) {
    let values = ride.Search_Categories;
    if (Buffer.isBuffer(values)) values = values.toString();
    if (typeof values === 'string') values = JSON.parse(values);
    // Existing in-progress rides can keep their original confirmed category.
    if (values == null) return [snapshotRide(ride)];
    if (!Array.isArray(values) || !values.length || values.length > 100)
        throw new Error('Invalid stored search categories');
    const seen = new Set();
    return values.map((value) => {
        const type = category(value.vehicle_type);
        if (
            !type ||
            seen.has(type) ||
            !Number.isFinite(Number(value.fare)) ||
            Number(value.fare) <= 0 ||
            Number(value.fare) > 999999.99 ||
            !Number.isFinite(Number(value.discount_amount || 0)) ||
            Number(value.discount_amount || 0) < 0 ||
            Number(value.discount_amount || 0) > Number(value.fare) ||
            !Number.isFinite(Number(value.customer_payable)) ||
            Number(value.customer_payable) < 0 ||
            !Number.isFinite(Number(value.organization_fee)) ||
            Number(value.organization_fee) < 0 ||
            Number(value.organization_fee) > Number(value.fare) ||
            money(Number(value.fare) - Number(value.discount_amount || 0)) !==
                money(value.customer_payable)
        ) {
            throw new Error('Invalid stored category fare');
        }
        seen.add(type);
        return { ...value, vehicle_type: type, search_family: searchFamily(value) };
    });
}
function categoryRide(ride, vehicleType) {
    const snapshot = rideCategories(ride).find(
        (value) => value.vehicle_type === category(vehicleType)
    );
    if (!snapshot) return null;
    // Never send another category's price or discount to a driver.
    return {
        ...ride,
        Search_Categories: undefined,
        Vehicle_Type: snapshot.label,
        Distance: snapshot.distance ?? ride.Distance,
        Duration: snapshot.duration ?? ride.Duration,
        Fare: snapshot.fare,
        Customer_Payable: snapshot.customer_payable,
        Rider_Discount: snapshot.discount_amount,
        Base_Fare: snapshot.base_fare,
        Per_Km_Rate: snapshot.per_km_rate,
        Night_Charge: snapshot.night_charge,
        Peak_Hour_Surcharge: snapshot.peak_hour_surcharge,
        Waiting_Charges: snapshot.waiting_charges,
        Is_Peak_Hour: snapshot.is_peak_hour ? 1 : 0,
        Is_Night_Ride: snapshot.is_night_ride ? 1 : 0,
        Fee_Percentage: snapshot.fee_percentage,
        Organization_Fee: snapshot.organization_fee
    };
}
function vehicleRooms(ride) {
    return [...new Set(rideCategories(ride).flatMap(value => eligibleDriverCategories(value.vehicle_type).map(type => `vehicle:${type}`)))];
}
module.exports = {
    category,
    searchFamily,
    driverRideCategories,
    eligibleDriverCategories,
    driverCategoryRide,
    snapshotRide,
    rideCategories,
    categoryRide,
    vehicleRooms
};
