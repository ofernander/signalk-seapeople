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

## Usage
Open **SignalK-SeaPeople** from the SignalK **Webapps** menu. It opens inside the SignalK admin UI, keeping its menu and toolbar. For a full-screen view (e.g. on a phone), go to `http://<signalk-server>:3000/signalk-seapeople/`.

- **Start trip / Stop trip** — start a SeaPeople trip now; on stop, save it to your logbook (Private, Following or Everyone) or discard it.
- **Auto** — starts a trip once the boat has been moving for a few minutes and ends it after it has been stopped for a while. Stays on across restarts.
- **Settings** — report interval, moving speed, Auto delays, turn capture, offline storage and trip defaults. Changing settings needs a SignalK admin login.

Positions are only sent while a trip is running.
