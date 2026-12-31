// This process-local configuration is only set by scripts/serveFoodLocal.js.
let config;

function enableLocalDebug(options) {
    if (config) throw new Error('Local debug is already configured.');
    config = Object.freeze(options);
}

module.exports = { enableLocalDebug, localDebug: () => config };
