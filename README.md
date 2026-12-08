# signalk-seapeople
Share your voyages on [SeaPeople](https://seapeopleapp.com) straight from your boat. SignalK-SeaPeople sends your vessel's position from SignalK to SeaPeople as trips, so your track shows up in the SeaPeople app and logbook without keeping a phone running.

![Screenshot](./assets/screenshots/main.png)

## Features
- **Start and stop trips** with one tap. When you stop, save the trip to your SeaPeople logbook as Private, Following or Everyone, or discard it.
- **Auto mode** starts a trip once you get under way and ends it after you've been stopped for a while. It uses your boat's navigation state when available, otherwise speed.
- **Live tracking**: your position reaches SeaPeople about once a minute while a trip is running, with extra points in turns so tacks and gybes show up properly.
- **Works offline**: start and stop trips with no signal at all. Every trip is kept on board and uploaded in order when you're back online, and shows in your logbook on the day you sailed it.
- **Fills gaps** from the Signal K tracks plugin when it's installed, so a trip starts at the dock and survives a SignalK restart.
- **Nothing lost quietly**: if a trip is ended in the SeaPeople app or another device takes over, unsent positions are kept for you to save or discard.
- **Live trip stats**: speed, distance, trip time, and what's been sent to and stored by SeaPeople.
- Opens right inside the SignalK admin, or full screen on a phone.

## Requirements
- A SeaPeople account on a plan that includes API tracking (Plus, Patron, Ambassador, Pro Deal or SailTime).
- A personal API key, created in the SeaPeople app under **Settings**. It's only shown once, so copy it straight away.
- SignalK with node 22.5 or newer. On a CerboGX or other VenusOS device, VenusOS v3.81 or higher.

### Works best with (optional)
- **Signal K Tracks** (`@signalk/tracks-plugin`): lets the plugin fill in positions it missed, such as the first minutes of an Auto trip or time while SignalK was restarting.
- **A navigation state source** such as Signal K Autostate (`@meri-imperiumi/signalk-autostate`): helps Auto tell when a trip has really ended. Setting your anchor alarm or stopping the engine at the dock ends it even with current running, and a slow drift on watch doesn't. Most useful if your boat also has an anchor alarm, engine data or a watch schedule in Signal K.

## Getting started
1. Install **SignalK-SeaPeople** from the SignalK App Store and restart SignalK.
2. In the SignalK admin, open **Plugin Config**, enable **SignalK-SeaPeople** and paste in your SeaPeople API key.
3. Open **SignalK-SeaPeople** from the **Webapps** menu and press **Start trip**, or turn on **Auto**.

Positions are only sent while a trip is running.

## How trips work
**Manual**: press **Start trip** when you leave and **Stop trip** when you arrive, then choose who can see it or discard it.

**Auto**: trips start and end on their own, and the trip is saved with your default visibility. Auto stays on across restarts. There's nothing to choose: it works out what your boat can tell it.

| | What Auto looks at | When |
|---|---|---|
| **Starting a trip** | Speed only | Moving at 1 knot or more for 2 minutes |
| **Ending a trip** | Your boat's navigation state, if it publishes a recent one; otherwise speed | Stopped for 30 minutes |

- **Starting goes by speed** so departures are picked up within a couple of minutes. If the Signal K tracks plugin is installed, the trip is filled in back to the moment you started moving, so it starts at the dock.
- **Ending can use navigation state** (for example from Signal K Autostate). *Anchored* or *moored* counts as stopped even if current is pushing the boat over 1 knot, for example when your anchor alarm is set or the engine is off at the dock. *Sailing* or *motoring* counts as under way even when you're drifting slowly, for example on watch. Without a navigation state, or if it's out of date, speed decides.
- The 1 knot, 2 minute and 30 minute values can be changed in **Settings**.

You can use both: Start and Stop always work, even with Auto on. After you stop a trip yourself, Auto waits until the boat has actually stopped before it starts the next one.

**Good to know**
- SeaPeople allows one tracking session per account. If your phone app is already tracking, the plugin waits and never takes over.
- SeaPeople needs at least two positions it keeps to save a trip, and it doesn't keep positions under 0.5 knots on the track line. A trip that never left the dock can't be saved: if you stopped it yourself, the plugin tells you and keeps it running so you can carry on or discard it; if Auto ended it, it's discarded.
- Restarting SignalK mid-trip carries on with the same trip, even without signal.
- Positions are stamped with your GPS time when SignalK has it, so a wrong clock on the SignalK server doesn't put your trip on the wrong date. If the GPS stops updating, recording pauses and picks up with the next good fix; the track joins the gap with a straight line.
- With no internet, trips start and stop on board as usual. Each is uploaded and saved, oldest first, once SeaPeople can be reached. The webapp shows how many trips are waiting.
- Trip names, photos and notes are added in the SeaPeople app after the trip is saved.

### Needs review
If a trip is ended in the SeaPeople app, or another device takes over tracking, before all positions were sent, the plugin keeps them and shows a **Needs review** card. Choose **Save** to send them as a trip, or **Discard**.

### Import a trip
Under **Import a trip**, choose where the trip comes from, choose who can see it (**Private** unless you change it) and press **Import**. The trip is saved to your SeaPeople logbook on the day it was sailed.

**GPX file**: pick a GPX track file.
- All track segments in the file become one trip; waypoints and routes are ignored. Every track point needs a time, and a file can have up to 10,000 points.
- Speed and course are taken from the file when it has them, otherwise worked out from the track.

**Signal K tracks**: pick a start and end time and press **Preview** to see what was recorded, then **Import**.
- Needs the Signal K tracks plugin (`@signalk/tracks-plugin`); this option only appears while it is installed and enabled. Only your own boat's recording is used, not tracks imported into it.
- A window can be up to 7 days; import a longer passage in parts. More than 10,000 positions are thinned to at most 10,000, spread evenly over time and keeping the first and last, so a night at anchor recorded every second doesn't crowd out the passage.
- Speed and course are worked out from the track, since the tracks plugin doesn't record them.
- Importing a time that overlaps a trip already sent to SeaPeople creates a second, duplicate trip.

For both:
- Where speed is worked out from the track and a position jumps implausibly (faster than about 49 knots), that point is sent without speed and course.
- Import is unavailable while a trip is being recorded. With no internet an import waits on board like any other trip.
- An import is kept until it has been uploaded, even with **Store positions while offline** turned off.
- To be verified: importing moves your SeaPeople map pin to the imported trip's positions, since every upload refreshes the pin.

## Settings
Settings are in the webapp, under **Settings**. Changing them needs a SignalK admin login; crew logins can still start and stop trips and turn Auto on or off.

| Setting | Default |
|---|---|
| Report interval | 60 seconds |
| Moving speed | 1 knot |
| Auto start after moving for | 2 minutes |
| Auto end after stopped for | 30 minutes |
| Extra points in turns | On, at 20° |
| Store positions while offline | On |
| Auto: save ended trips | On |
| Default trip visibility | Everyone |

**Privacy:** trips are saved as **Everyone** (public) by default. Change **Default trip visibility** to Private or Following if you'd rather publish them yourself from the SeaPeople app. Whether your boat shows on the live map is your SeaPeople **Live / Hidden** setting, which the plugin doesn't change.

The API key, and the advanced position path and batch size, are in **Plugin Config**.

## Troubleshooting
| What you see | What to check |
|---|---|
| "SeaPeople rejected the API key" | The key in Plugin Config, or create a new one in the SeaPeople app. |
| "Plan does not include API tracking" | Your SeaPeople plan needs to include API tracking. |
| "Other device" | Your phone or another device is tracking. End that trip in the SeaPeople app. |
| Trip not in your logbook | Private trips don't appear in the feed; check your own profile's logbook. |
| "Waiting for GPS position" | SignalK needs a position source; the advanced position path is in Plugin Config. |
| Points sent but few stored | SeaPeople leaves out slow positions (under 0.5 knots) and GPS jumps. |

For more detail, turn on debug logging for **signalk-seapeople** in the SignalK server log.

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

Not officially endorsed by or affiliated with [seapeopleapp.com](https://seapeopleapp.com).