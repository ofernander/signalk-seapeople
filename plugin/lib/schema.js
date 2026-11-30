/**
 * Plugin configuration schema.
 *
 * The config page is the only UI. Saving it makes SignalK call stop() then
 * start() with the new settings, so `trackingMode` doubles as the trip control:
 * switching it to Off and pressing Submit ends the SeaPeople session (saving or
 * discarding the trip per the settings below) and frees it for other devices.
 */
module.exports = {
  type: 'object',
  required: ['apiKey'],
  properties: {
    apiKey: {
      type: 'string',
      title: 'SeaPeople API Key',
      description: 'Personal API key from SeaPeople Settings. Starts with "spk_" and is shown only once when created. Requires a plan that includes API tracking.'
    },

    trackingMode: {
      type: 'string',
      title: 'Tracking',
      description: 'On: hold the SeaPeople tracking session and send positions. Off: end the session (saving or discarding the trip as set below) so another device, such as the SeaPeople phone app, can track.',
      enum: ['on', 'off'],
      enumNames: ['On — share position', 'Off — end session'],
      default: 'on'
    },

    saveTrip: {
      type: 'boolean',
      title: 'Save Trip to Logbook When Switched Off',
      description: 'When Tracking is switched Off, copy the track into the SeaPeople logbook as a trip. Unchecked discards the track.',
      default: true
    },

    tripVisibility: {
      type: 'string',
      title: 'Saved Trip Visibility',
      description: 'Who can see a saved trip. Only applies when the trip is saved.',
      enum: ['private', 'following', 'everyone'],
      enumNames: ['Private (only you)', 'Following (people you follow)', 'Everyone'],
      default: 'private'
    },

    positionPath: {
      type: 'string',
      title: 'Position Path',
      description: 'SignalK path to read vessel position from.',
      default: 'navigation.position'
    },

    interval: {
      type: 'number',
      title: 'Report Interval While Moving (seconds)',
      description: 'How often to record and send a position while the vessel is moving.',
      default: 60,
      minimum: 10,
      maximum: 3600
    },

    minSpeed: {
      type: 'number',
      title: 'Moving Speed Threshold (knots)',
      description: 'At or above this speed over ground the vessel counts as moving. Below it the vessel counts as stationary and turn detection is skipped, since course over ground is unreliable at low speed.',
      default: 1,
      minimum: 0,
      maximum: 20
    },

    stationaryInterval: {
      type: 'number',
      title: 'Report Interval While Stationary (minutes)',
      description: 'How often to send a position while stationary, so the SeaPeople map pin stays current at anchor or in the marina. Set to 0 to send nothing while stationary.',
      default: 60,
      minimum: 0,
      maximum: 1440
    },

    turnBoost: {
      type: 'boolean',
      title: 'Capture Extra Points in Turns',
      description: 'While moving, record an additional point when course changes sharply, so tacks, gybes and headland roundings are captured in detail.',
      default: true
    },

    turnThreshold: {
      type: 'number',
      title: 'Turn Sensitivity (degrees)',
      description: 'How much course over ground must change since the last recorded point to trigger an extra point.',
      default: 20,
      minimum: 1,
      maximum: 180
    },

    offlineBuffer: {
      type: 'boolean',
      title: 'Store Positions While Offline',
      description: 'Keep positions locally while SeaPeople cannot be reached and send them once the connection returns. Unchecked drops positions that fail to send.',
      default: true
    },

    batchLimit: {
      type: 'number',
      title: 'Max Points Per Upload',
      description: 'Cap on points sent per request. A backlog drains over successive uploads. The SeaPeople API accepts at most 1000.',
      default: 500,
      minimum: 1,
      maximum: 1000
    }
  }
};
