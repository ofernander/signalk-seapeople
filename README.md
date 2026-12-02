# signalk-seapeople
Share your voyages on [SeaPeople](https://seapeopleapp.com) straight from your boat. SignalK-SeaPeople sends your vessel's position from SignalK to SeaPeople as trips, so your track shows up in the SeaPeople app and logbook without keeping a phone running.

![Screenshot](./assets/screenshots/main.png)

## Features
- **Start and stop trips** with one tap. When you stop, save the trip to your SeaPeople logbook as Private, Following or Everyone, or discard it.
- **Auto mode** starts a trip once you get under way and ends it after you've been stopped for a while.
- **Live trip stats**: speed, distance, trip time and what's been sent to SeaPeople.
- **Works offline**: positions are stored on board while you're out of signal and sent when you're back online.
- **Extra points in turns**, so tacks and gybes show up properly on your track.
- Opens right inside the SignalK admin, or full screen on a phone.

## Requirements
- A SeaPeople account on a plan that includes API tracking (Plus, Patron, Ambassador, Pro Deal or SailTime).
- A personal API key, created in the SeaPeople app under **Settings**.
- SignalK with node 22.5 or newer. On a CerboGX or other VenusOS device, VenusOS v3.81 or higher.

## Getting started
1. Install **SignalK-SeaPeople** from the SignalK App Store and restart SignalK.
2. In the SignalK admin, open **Plugin Config**, enable **SignalK-SeaPeople** and paste in your SeaPeople API key.
3. Open **SignalK-SeaPeople** from the **Webapps** menu and press **Start trip**, or turn on **Auto**.

Positions are only sent while a trip is running.

## Building locally
```bash
git clone https://github.com/ofernander/signalk-seapeople.git
cd signalk-seapeople
npm link
cd ~/.signalk
npm link signalk-seapeople
```
Then restart SignalK and follow steps 2 and 3 above.

## License
The plugin code is licensed under [GPL-3.0](LICENSE).

The SeaPeople app icon is © SeaPeople, Inc. and is used to identify the service this plugin connects to. It is not covered by the plugin's license. Icon source: [seapeopleapp.com](https://seapeopleapp.com).
