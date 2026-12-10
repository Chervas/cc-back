'use strict';

// Matches the Google Ads conversion catalogue accepted by the broker. Keep
// the audit codec self-contained so the sink can validate the captured count.
module.exports = Object.freeze({ MAX_GOOGLE_CONVERSION_EVENTS: 9 });
