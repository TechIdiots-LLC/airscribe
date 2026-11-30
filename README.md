# AirScribe

*Writes down what is on the air.*

A web front end for Bluetooth handheld radios. A server pairs with the radios,
listens to each one, splits the audio into one clip per transmission using the
radio's own start/end-of-audio markers, transcribes every clip, and shows the
text with audio and text downloads in a browser.

Rebuilt from the web/voice work in an HTCommander fork as a server-side
application, because browsers can only reach a radio's Bluetooth LE control
channel, not the Classic Bluetooth audio channel that transcription needs.

```sh
npm install
npm run simulate        # fake radio + mock transcriber, no hardware needed
# then open http://127.0.0.1:8100 , Scan, Add, Connect
```

## Status

| Piece | State |
| --- | --- |
| Web UI: radios, live status, transcript feed, search, downloads | working (against the simulator) |
| Segmenting audio into one clip per transmission | working; replaying a real 3-transmission capture yields 3 clips |
| Pluggable transcription: sherpa-onnx, whisper.cpp (per clip or a warm whisper-server), any command, mock | working; not yet run against a real model |
| Intel GPU transcription through OpenVINO or whisper.cpp's Vulkan backend | OpenVINO working on an Arc A750 from a Proxmox container; whisper.cpp with Vulkan not yet run on a GPU |
| Proxmox LXC template and .deb, built and boot-tested by GitLab CI | working |
| Radios from an LXC container: the `bumble` backend, a USB dongle without the system's Bluetooth | working: in an unprivileged Proxmox container it connected to a real UV-Pro and recorded its transmissions, see [docs/proxmox.md](docs/proxmox.md) |
| Admin → Server → Updates: install a newer release from the browser | working against local releases; see [docs/updating.md](docs/updating.md) |
| Radio registry, keyed by MAC, HTCommander model table | working |
| Python sidecar protocol + simulator | working, tested end to end |
| Real radio link (BlueZ RFCOMM control + SBC audio) | working — connects, decodes audio and disconnects cleanly against a real UV-Pro |
| Protocol assumptions (service UUID, GAIA framing, status bits, SBC parameters) | confirmed against a real UV-Pro — see [docs/bluetooth.md](docs/bluetooth.md#verified-against-a-real-uv-pro) |
| Audio frame codec (`sidecar/htframe.py`) | parses a real 248 kB / 799-frame capture, end markers included |
| Feed: paging, search, channel filter, Play new, cleanup; Insights; Map of channels | working (checked in a browser against simulated radios and seeded data) |
| Accounts, roles and invite links; sign-ins kept across restarts | working (checked in a browser), see [docs/accounts.md](docs/accounts.md) |
| Signing in with Google, GitHub, Discord or Facebook, once linked | working against a stand-in provider; not yet against the real ones, see [docs/linked-logins.md](docs/linked-logins.md) |
| Map → Find and Find all: a channel's place from Uniden's database, RadioReference and the FCC licence | working against a stand-in for RadioReference's API; signing in and the ZIP code lookup checked with a real account, Find on real listings not yet; Uniden's database imported from a real SD card (a .zip in Chromium) and matched against real Massachusetts channels, see [docs/radioreference.md](docs/radioreference.md) |
| A radio's channels: every slot of a region read, written (read back to check), backed up and put back | working against the simulator and a stand-in for the radio; not yet on a real UV-Pro, see [docs/channels.md](docs/channels.md) |
| Stations near me: RadioReference's listings for the county written to a radio, receive-only | working against the simulator and the stand-in for RadioReference; not yet with real listings, see [docs/radioreference.md](docs/radioreference.md#stations-near-me-writing-listings-to-a-radio) |
| Packets: APRS and the radios' BSS, from the radio's own modem (notifications or KISS) and from AirScribe's own AFSK modem on the audio, in a list and on the Map | working against the simulator and test packets; the AFSK modem on synthesized packets and real static; not yet on a real radio, see [docs/packets.md](docs/packets.md) |
| A Uniden SDS150/SDS100/SDS200 scanner, its recordings sent in through radiocli with talkgroup and unit | working against recordings made in the tests; not yet with radiocli or a real scanner, see [docs/scanners.md](docs/scanners.md) |
| A Uniden SDS150 over Bluetooth LE (bumble backend): its audio and what it is on, its screen, keys and waterfall, as U/AWARE has them, no sound card | working on a real SDS150 (pairing, reconnecting, the screen, transcribed audio, its menus from the keypad, its waterfall); the keys U/AWARE wasn't seen sending not yet tried on it. See [docs/scanners.md](docs/scanners.md#over-bluetooth-sds150), and [docs/sds150-bluetooth.md](docs/sds150-bluetooth.md) for the protocol |
| Delayed publishing to a public page | built: visitors who aren't signed in see what's published, behind the delay, on the same address; the podcast feed not built. See [docs/publishing.md](docs/publishing.md) |
| Two-step verification (passkeys, authenticator apps, recovery codes) for controlling radios and Admin | working through the API and in Chromium with a virtual passkey; not yet with a real phone or key, see [docs/two-step.md](docs/two-step.md) |
| Findings: a language model picks plates, addresses, roads and the like out of transcripts, a watch list, a webhook, the roads mentioned on the Map; admins only | working against a stand-in model server, through the API and in Chromium; roads from a real OpenStreetMap extract and Overpass; not yet with a real model, see [docs/findings.md](docs/findings.md) |
| RTL-SDR dongles: AirScribe tunes them itself, every channel in a 1.6 MHz span heard at once, other spans scanned; FM, AM and CTCSS | working on made-up signals through a stand-in for rtl_tcp; not yet on a real dongle, see [docs/sdr.md](docs/sdr.md) |
| Digital modes beyond packets (IRC, file transfer) | design only, see [docs/digital-modes.md](docs/digital-modes.md) |

Documentation: [installing](docs/installing.md) · [accounts](docs/accounts.md) ·
[linked sign-ins](docs/linked-logins.md) · [two-step verification](docs/two-step.md) · [Proxmox template](docs/proxmox.md) ·
[updating](docs/updating.md) · [testing](docs/testing.md) ·
[publishing](docs/publishing.md) ·
[segmentation](docs/segmentation.md) ·
[transcription](docs/transcription.md) · [findings](docs/findings.md) · [Bluetooth link](docs/bluetooth.md) ·
[a radio's channels](docs/channels.md) · [packets](docs/packets.md) · [scanners](docs/scanners.md) · [RTL-SDR dongles](docs/sdr.md) ·
[the SDS150's Bluetooth protocol](docs/sds150-bluetooth.md) · [finding channels](docs/radioreference.md) · [digital modes](docs/digital-modes.md)

Developed against a **BTech UV-Pro**, which is also BenLink's original target
and the best-tested model upstream.

Tests: `npm test` (44 Node tests) and `npm run test:py` (13 Python tests).
The store and API tests need Node 22.5+ (`node:sqlite`) and report as skipped
on older Node. Neither suite needs a radio or a speech model.

## Requirements

- Node 22.13+ or 24
- Python 3 on the same host as the radios
- Ubuntu 22.04 / 24.04 with BlueZ for real radios (Windows can run the
  simulator; the Windows Bluetooth backend is not planned yet)
- `ffmpeg` with the SBC decoder, to turn the radio's audio into PCM
- For transcription: `pip install sherpa-onnx` and a model — see
  [docs/transcription.md](docs/transcription.md). whisper.cpp and any
  transcript-printing command also work, and OpenVINO or whisper.cpp built
  with Vulkan runs on an Intel GPU.

## Configuration

Copy [airscribe.config.json.sample](airscribe.config.json.sample) and pass it with
`--config`. The server binds to `127.0.0.1`; binding anywhere reachable is
refused unless `auth.tokens` is set (send `Authorization: Bearer <token>`, or
open the page with `?token=<token>`).

## Layout

- `src/` Node server: `api.js` routes, `manager.js` pipeline, `segmenter.js`,
  `stt/` engines, `store.js` SQLite, `sidecar.js` child-process client,
  `models.js` radio table
- `sidecar/` Python helpers (JSON lines on stdio): the Bluetooth backend, the
  sherpa-onnx transcription worker, the audio frame codec, and their tests
- `public/` the web UI (no build step)
- `tools/` diagnostics — `bringup-linux.sh` checks an Ubuntu host is ready and
  browses a radio's SDP; `probe-radio.ps1` sends read-only GAIA queries over
  Bluetooth SPP; `probe-aoc.py` finds the BS AOC audio channel and captures its
  frames through the project's own codec

## License

Apache-2.0, matching HTCommander, so code can move between the projects
freely. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).

## Credits

The radio protocol comes from the work of Kyle Husmann (KC3SLD) and the
[BenLink](https://github.com/khusmann/benlink) project, via
[HTCommander](https://github.com/Ylianst/HTCommander) by Ylian Saint-Hilaire.
See [NOTICE.md](NOTICE.md). An amateur radio licence is required to transmit.

The Map's Find uses the [RadioReference.com](https://www.radioreference.com)
database through its web service, with the user's own Premium account; data
courtesy of RadioReference.com.
