# The app in an iPhone simulator

`.github/workflows/ios-sim.yml` builds the app, installs it in an iPhone simulator with Dynamic Island and uses it with
real touches against the server of this repository, with a throwaway account and three generated songs. Each check comes
out as an annotation of the run; the pictures, the logs and the `.xcresult` are its artifact.

It runs by hand, or on a push to the branch `prueba-ios`.

| File | What it does |
| --- | --- |
| `sim.py` | Makes the songs, chooses the iPhone, listens to the page and the test, writes the annotations |
| `probe.js` | Goes into the copy of the page that gets built, and says how it is: zoom, song, last touch |
| `SimTests/` | The XCUITest that touches the app |

`sim.py prepare` adds the probe and allows plain http. It changes the app that gets built, so it only runs in CI.

To add a check, give it a name in `CHECKS` (`sim.py`) and send it with `check` in `SimTests.swift`. One that never ran
counts as failed.

## What a simulator cannot show

- Suspending: iOS stops the apps of a locked iPhone to save memory and battery, and a simulator is far less strict.
  "The song goes on" here means that nothing in the app stops it, not that iOS lets it play for hours.
- Real sound, silent switch, Bluetooth, AirPlay, calls and Siri, and the controls of a real lock screen.
- How Liquid Glass looks and how smooth it is on the graphics of an iPhone: here they are those of a virtual Mac.
- Safari's engine on an older iOS, or a server behind https with a real certificate: here it is plain http.
- Signing: the `.ipa` for AltStore is signed again by whoever installs it.
