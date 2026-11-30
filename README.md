# signalk-seapeople
SignalK plugin that publishes the vessel's position to SeaPeople using the SeaPeople Tracking API.

> Work in progress — not yet functional.

## Requirements
- A SeaPeople account on a plan that includes API tracking (Plus, Patron, Ambassador, Pro Deal, SailTime). Freemium and Friends & Family plans do not include it.
- A personal API key, created in SeaPeople under **Settings**.

## Dependencies
node >=22.5.0

SignalK running on CerboGX or device with VenusOS requires VenusOS v3.81 or higher.

## Installation
To build locally:
```bash
git clone https://github.com/ofernander/signalk-seapeople.git
cd signalk-seapeople
npm link
cd ~/.signalk
npm link signalk-seapeople
```

Restart SignalK, enable the plugin, and paste your SeaPeople API key into the plugin configuration.
