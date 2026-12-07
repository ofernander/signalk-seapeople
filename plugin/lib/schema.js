/**
 * Plugin configuration schema (SignalK admin Plugin Config page).
 *
 * Only the API key and advanced options live here. Trip controls and the user
 * settings (intervals, speeds, delays, trip defaults) are in the plugin's
 * webapp and stored by Settings in the data directory — see settings.js for
 * why they are kept apart.
 */
module.exports = {
  type: 'object',
  description: 'Trips and tracking settings are controlled from the SeaPeople webapp (Webapps menu).',
  required: ['apiKey'],
  properties: {
    apiKey: {
      type: 'string',
      title: 'SeaPeople API Key',
      description: 'Personal API key from SeaPeople Settings. Starts with "spk_" and is shown only once when created. Requires a plan that includes API tracking.'
    },

    positionPath: {
      type: 'string',
      title: 'Position Path (advanced)',
      description: 'SignalK path to read vessel position from.',
      default: 'navigation.position'
    },

    batchLimit: {
      type: 'number',
      title: 'Max Points Per Upload (advanced)',
      description: 'Cap on points sent per request. A backlog drains over successive uploads. The SeaPeople API accepts at most 1000.',
      default: 500,
      minimum: 1,
      maximum: 1000
    },

    telemetry: {
      type: 'boolean',
      title: 'Send anonymous usage statistics',
      description: 'Once a day: a random install ID, the plugin and Signal K versions, and which features are switched on. Never your position, vessel or SeaPeople account. See "Usage statistics" in the README.',
      default: true
    }
  }
};
