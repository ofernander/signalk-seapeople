# Changelog

## 0.5.0

- Import a trip from a GPX file: pick the file under **Import a trip** and choose who can see it (Private unless you change it). The trip is saved to your SeaPeople logbook on the day it was sailed, using the times in the file.
- Import a trip from the Signal K tracks plugin: pick a start and end time (up to 7 days), preview what was recorded, and import it. Long passages are thinned evenly over time to 10,000 points. This option only appears when the tracks plugin is installed and enabled.


## 0.4.0

- Uses the official SeaPeople app icon in place of auto generated icon.

## 0.3.0

- Trips work fully offline: start and stop as many trips as you like with no internet. Each is kept on board with its own save choice and uploaded and saved, oldest first, when SeaPeople is reachable. Previously a trip started and stopped offline was lost, and trips after one that ended offline weren't recorded.
- A trip that was running when SignalK restarted carries straight on, with or without internet.
- New "Trips waiting" row in the webapp, and the header shows Offline when SeaPeople can't be reached.
- Positions use GPS time (navigation.datetime) when it's available, instead of the SignalK server's clock.
- If the GPS stops updating, recording pauses instead of repeating the last position, and resumes with the next fresh fix.

## 0.2.0

- Auto starts trips by speed, so departures are picked up within a couple of minutes.
- Auto ends trips using your boat's navigation state when it publishes one (for example from Signal K Autostate): an anchor alarm or engine off at the dock ends the trip even with current running, and drifting on watch keeps it open. Otherwise speed decides, as before.
- Fills in missed positions from the Signal K tracks plugin when it's installed: the start of an Auto trip back to the dock, and any time SignalK was restarting mid-trip.
- Restarting SignalK without signal mid-trip no longer leaves a gap: positions are recorded straight away and kept once SeaPeople confirms the trip is still running.
- If a trip is ended in the SeaPeople app or another device takes over before everything was sent, the unsent positions are kept and a **Needs review** card lets you save them as a trip or discard them.
- Saved trips now default to **Everyone** (public). Change **Default trip visibility** in Settings if you prefer Private or Following.
- New "Nav state" and "Filled from tracks" rows in the webapp.
- Recommends the Signal K tracks plugin and Signal K Autostate in the App Store.
- README: how Auto starts and ends trips, settings, privacy and troubleshooting.

## 0.1.0

First release.

- Sends your vessel's position from SignalK to SeaPeople as trips.
- Start and stop trips from the webapp; save to your SeaPeople logbook as Private, Following or Everyone, or discard.
- Auto mode: starts a trip once you're under way and ends it after you've been stopped for a while.
- Live trip stats: speed, distance, trip time, points sent and points stored by SeaPeople.
- Positions are stored on board while offline and sent when the connection returns.
- Extra points in turns.
- Webapp opens inside the SignalK admin UI, or full screen at `/signalk-seapeople/`.
