# Bluetooth link

## Why a Python sidecar

The radio's audio is Classic Bluetooth (RFCOMM), which Node cannot open and
browsers cannot reach. Python's standard library can: `socket.AF_BLUETOOTH` with
`BTPROTO_RFCOMM` is built in on Linux, so the transport needs no third-party
packages. The Node side only sees JSON lines (`src/sidecar.js`), so the backend
can be replaced without touching it.

## What the radio exposes

Taken from HTCommander upstream `main` (Dart), chiefly
`src/linux/runner/bluetooth_classic_plugin.cc`, `src/lib/radio/audio_engine.dart`
and `src/lib/radio/gaia_protocol.dart`. This corrects an earlier version of this
page that was written from the older C# code.

**Recognising a radio.** A device is a compatible radio when BlueZ lists the
vendor service `39144315-32fa-40db-85ed-fbfeba2d86e6` ("BS AOC") in its `UUIDs`.
This is what `sidecar/btinfo.py` checks, and it replaces name matching.

**Two RFCOMM channels, both found through SDP:**

| Channel | Service | Carries |
| --- | --- | --- |
| Control | Serial Port, `0x1101` | GAIA-framed commands and status |
| Audio | vendor BS AOC UUID above; falls back to Generic Audio `0x1203` on models without it | SBC audio |

The channel number differs per radio and must be looked up with an SDP query
(the reference does this in C with `libbluetooth`; from Python, `sdptool browse`
or BlueZ's D-Bus `Device1` are the options, not yet tried).

**Control framing (GAIA).** `FF 01 <flags> <len> <group_hi group_lo cmd_hi cmd_lo> <data>`.
`len` is the data length, `flags & 1` says a checksum byte follows, total frame
length is `len + 8 + checksum`. Command and group numbers are in
`gaia_protocol.dart`; the older `web/radio.js` in the HTCommander fork has the
same tables. The status packet carries the receive/squelch flags and RSSI.

**Audio framing.** `0x7E <cmd> <payload> 0x7E`, with `0x7D`/`0x7E` in the
payload sent as `0x7D, byte ^ 0x20`. `sidecar/htframe.py` implements and tests
this. Commands received: `0x00`/`0x03` audio, `0x01` end of audio, `0x02` ack,
`0x09` the radio echoing audio it is itself transmitting. To transmit, send
`escape(0x00, sbc_frame)`; to stop, send `7E 01 00 01 00 00 00 00 00 00 7E`.

**Codec.** SBC, 32 kHz, mono, 16 blocks, 8 subbands, loudness allocation —
all four read straight out of a real stream's SBC header and confirmed.
**Received audio is bitpool 18**, giving 44-byte frames of 128 samples, which
is 4 ms each. Upstream's encoder uses bitpool 40 when transmitting, so the two
directions differ; read the bitpool from the stream rather than assuming
either.

**Pairing.** Do it once with `bluetoothctl` or the desktop UI. Upstream's
[Paring.md](https://github.com/Ylianst/HTCommander/blob/main/docs/Paring.md)
notes that two Bluetooth devices must be paired in quick succession.

## Segmenting: the radio's own audio boundaries

The radio brackets each transmission itself: audio frames (`0x00`/`0x03`) begin
a run and a `0x01` frame ends it, and `0x09` marks audio the radio is itself
transmitting. This is the boundary to trust, and it is what
[src/segmenter.js](../src/segmenter.js) is built around — see
[segmentation.md](segmentation.md).

**A backend must therefore emit `audio-start` and `audio-end` around each run**,
with `transmit: true` for a `0x09` run. Squelch and energy remain a fallback,
never the primary signal.

## Verified against a real UV-Pro

Checked on 2026-09-21 against a BTech UV-Pro (firmware 0.8.12, 30 channels)
from a Windows VM with a USB Bluetooth adapter passed through, using
[tools/probe-radio.ps1](../tools/probe-radio.ps1). Everything below is
observed, not read from someone else's source.

**The BS AOC service UUID is right.** A paired UV-Pro exposes
`{39144315-32FA-40DB-85ED-FBFEBA2D86E6}`, named `BS AOC` in its own SDP
record. This is what `sidecar/btinfo.py` keys on to tell a radio from a
headset.

**The radio can appear as more than one Bluetooth device.** The unit tested
had two bonds, `38:D2:00:01:56:21` and `38:D2:00:01:56:51` — 0x30 apart, not
adjacent — each exposing its own copy of the services. This is presumably the
"pair two devices in quick succession" quirk upstream documents.

Worth knowing before you rely on it: when that host was later re-paired from
scratch, **only `...:51` came back**, and it alone carried the control and
audio services this project needs. So treat the second bond as something that
may appear rather than something to require, and do not compute one address
from the other.

**Services exposed per device:** SPP `0x1101` (control), HFP `0x111F`, and
the BS AOC vendor service (audio). Windows binds the first two to inbox
drivers and leaves BS AOC without one, which is correct — an RFCOMM service
is reached by socket, not through a driver.

**GAIA framing is exactly as described above.** `GET_DEV_INFO` (group 2,
command 4) sent as `FF 01 00 00 00 02 00 04` returned
`FF 01 00 05 00 02 80 04 00 00 01 00 8C`: the `payload + 8 + checksum` length
rule holds, the flags byte was 0 (no checksum), and the response carried the
request's command number with `0x8000` set.

**The HT status bit layout is confirmed.** `GET_HT_STATUS` (command 20)
returned `00-02-80-14-00-82-01-00-80`, which decodes through the reference
parser's offsets as power on, scanning, squelch closed, not receiving, not
transmitting, RSSI 0 — an idle handheld hearing nothing. **These are the
`is_in_rx` and `is_sq` bits the segmenter uses as its fallback signal**, so
that path is now known to be reading real fields rather than a guess.

The radio also reports `is_aoc_connected`, which was false throughout: the
audio channel is a separate RFCOMM connection that nothing had opened.

**The link must be up before an RFCOMM connect will work.** From cold, a raw
RFCOMM connect to the radio fails with "destination host was down" or simply
times out; once the link is established it connects in about 0.1 s. On Windows
opening the SPP COM port is enough to bring it up. **This is why the Linux
backend must call BlueZ's `Connect()` on the device before opening any
socket** — HTCommander's Linux code does exactly that, and now the reason is
clear rather than incidental.

**Channel numbers on the unit tested** were SPP/control on **4** and BS AOC
audio on **2**. These are per-device and must still be resolved through SDP —
do not hardcode them. Two things make them findable: the control channel
collides with the Windows SPP COM port, and **the audio channel identifies
itself**, because opening it flips `is_aoc_connected` in the HT status. That
second trick needs no audio and no SDP, and is what
[tools/probe-aoc.py](../tools/probe-aoc.py) uses.

**Python can open RFCOMM on Windows.** `socket.AF_BLUETOOTH` with
`BTPROTO_RFCOMM` and an `(mac, channel)` address works on Windows CPython, so
a Windows backend for the sidecar is feasible. Only RFCOMM is exposed, though
— `BTPROTO_L2CAP`, `BTPROTO_HCI` and `BTPROTO_SCO` are all absent — and there
is no SDP lookup, which is the real gap.

**Audio only flows when the radio has audio.** With the radio idle and
scanning, the AOC channel stays completely silent: 0 bytes over a 20 s
capture, with every status poll reporting `is_in_rx=False, is_sq=False,
rssi=0`. The channel being open is not enough; the squelch has to open.

**The audio stream parses, and the run markers are real.** A 45 s capture of
a scanned emergency group returned 248 kB and 799 frames, which
`sidecar/htframe.py` decoded without complaint: 796 audio frames (`0x00`) and
**three `0x01` end-of-audio markers**, one per transmission, carrying 2.0 s,
5.7 s and 14.5 s of audio. Status polls taken during the capture tracked it,
reporting `is_in_rx` and `is_sq` true with RSSI 6-10 while each station was
on the air and zero between them.

That is the segmentation design confirmed on the air rather than in theory:
the radio does bracket each transmission, and this project's own codec reads
those brackets. See [segmentation.md](segmentation.md#confirmed-against-a-real-radio).

**A note on the transport used.** These queries went over the SPP service as
a Windows COM port, not a raw RFCOMM socket, which is a convenient shortcut on
Windows but not what the Linux backend will do. The GAIA bytes on the wire are
the same either way, which is why the result transfers.

## Confirmed again on Linux

Pairing a UV-Pro to Ubuntu 24.04 with BlueZ (adapter `E0:D3:62:64:43:1D`)
resolved these services on `38:D2:00:01:56:51`:

| UUID | What |
| --- | --- |
| `00001101-…` | Serial Port (SPP) — the control channel |
| `0000111f-…` | Handsfree Audio Gateway |
| `00001200-…` | PnP Information |
| `000088a1-…` | vendor, purpose unknown |
| `39144315-32fa-40db-85ed-fbfeba2d86e6` | **BS AOC** — the audio channel |

Two details that matter for detection:

**Before pairing, the advertisement carries only `000088a1` and `0000111f`.**
BS AOC appears only once SDP has been resolved, which happens at pairing. So
keying on BS AOC — which is what `sidecar/btinfo.py` does — identifies
*paired* radios, and that is the right scope, because `bluetoothctl devices`
lists known devices. An unpaired radio would have to be recognised by
`000088a1` instead, if discovery of strangers is ever wanted.

**`Modalias: bluetooth:v000Ap0002d0003`** names Bluetooth SIG vendor `0x000A`
— CSR — which is why the control protocol is GAIA, CSR's own. It matches the
`VID&0001000A_PID&0002` seen on Windows, so both hosts agree.

The device class is `0x00200404`, an audio/video wearable headset, so BlueZ
shows it with a headset icon. That is cosmetic, not a sign it is being treated
as a plain headset.

Dropping the link immediately after pairing (`disconnected with reason 3`) is
normal — the bond is stored, and the link is re-established on demand.

**`bluetoothctl connect` fails on purpose, and that is fine.** It reports
`org.bluez.Error.NotAvailable: br-connection-profile-unavailable` — but look
at what precedes it: the ACL link comes up and `ServicesResolved: yes`.
BlueZ's `Device1.Connect()` tries to hand every known service to a profile
driver, and nothing on the system claims SPP or a vendor UUID, so it reports
having nothing to connect. The baseband link is established regardless, which
is all this project needs, because the RFCOMM sockets are opened directly.

Two consequences. The backend must not treat a failed `Connect()` as fatal.
And `sdptool browse` cannot be relied on here: it wants a live link that
`Connect()` refuses to leave standing.

### What the probe found

On the UV-Pro tested, channels 1-4 accept connections and 5-30 refuse.

| | Linux (BlueZ) | Windows |
| --- | --- | --- |
| control (answers GAIA) | **1** | **4** |
| BS AOC audio | **2** | **2** |

**Channel numbers are not stable, so they cannot be cached.** Channel 1
answered GAIA during one probe and refused with `ECONNREFUSED` minutes later,
with the radio still paired and in range. `ECONNREFUSED` rather than a timeout
means the radio answered and declined, so this is the radio's own channel
bookkeeping, not a link problem — most often right after an earlier session on
that channel closed. **The backend must rediscover channels on each connect,
and retry a refusal rather than treat it as fatal.**

### Confirmed working on Linux

With the channel numbers given rather than probed, both channels open and
behave:

```
control channel 1: open (held)
  GAIA replied: True
audio channel 2: open (held), is_aoc_connected=True
```

That is the whole transport proven on the target OS: RFCOMM sockets from
Python, GAIA on the control channel, and the radio confirming the audio
channel is attached. Passing `--control`/`--audio` to skip probing is what
made it reliable, because probing spends sessions the radio is slow to free.

**A control session does not survive the process.** A second run moments later
was refused on channel 1, even though the first exited cleanly through its
`finally`. Whether a longer settle, or `bluetoothctl disconnect`, or only a
power cycle recovers it is not yet established — but a server should assume it
gets **one** control session per link and hold it, rather than reconnecting
per operation.

### The control channel is opened once and held

This is the rule that matters most, and it took several wrong guesses to see.

On a freshly reset radio, discovery works: channel 1 answers GAIA, channel 2
flips `is_aoc_connected`. **Close the control channel and reopen it, and the
radio refuses it** — immediately, with `ECONNREFUSED`. Repeat that a few times
and it refuses permanently: no channel answers GAIA any more, while 2, 3 and 4
still accept connections. The control service is wedged until the radio's
Bluetooth is power-cycled, and nothing host-side recovers it.

`shutdown()` before `close()` and a settling pause help a channel that was
merely probed and rejected. They do **not** make a control channel reopenable.

So: **open control once, and hold it for as long as the radio is in use.** The
same goes for the audio channel. Discovery has to hand back live sockets, not
channel numbers, because a channel number you have to reconnect to is worth
nothing. This is a hard requirement on the backend, not a tooling detail.

**The channel is read from the radio.** The status poll carries the current
channel index, split across two bytes, and `READ_RF_CH` returns each
channel's name and frequencies. The table is read once at connect, because it
rarely changes and every request competes with the audio channel. A
transmission records the channel its run *started* on: a scanning radio has
often moved on by the time the clip is written.

**The server reports the radio's battery**, polled once a minute via
READ_STATUS with power-status type 4, and warns as it crosses 20%, 10% and
5%. This is not a nicety: a flat battery is the one failure nothing on this
side can recover from, and it is what ended the first long capture — the
radio was not plugged in. Reconnection cannot help a radio that is off, so
the only defence is noticing beforehand.

**The server retries a dropped radio rather than giving up**, with the wait
doubling from 5 s to 5 minutes. That does not rescue a flat battery, but it
does mean a radio put back on charge and switched on is picked up within a
few minutes without anyone touching the server. Retrying hard would achieve nothing: the radio
refuses a reconnect until it has settled, and each refused attempt costs it a
session it frees slowly. Upstream HTCommander reaches the same conclusion from
the other direction — its auto-reconnect scans first and only connects to
radios that actually appear, rather than attempting blind.

An explicit disconnect is never retried, so "stop" means stop.

**When the radio gets into that state, power-cycle its Bluetooth.** Nothing on
the host side recovers it, because the stuck state is the radio's.

**And keep other hosts off it.** These radios serve one host at a time, and a
second machine that still has the radio paired and trusted will try to
reconnect on its own and take the control channel. When testing from one host,
unpair or disable the adapter on the others.

**Audio was channel 2 on both hosts**, which is the number that matters most.
Control differs, and the likely reason is that more than one channel speaks
GAIA: the Windows run was told to use 4 and it worked, while the Linux probe
stopped at the first channel that answered, which was 1. Either way it
confirms the rule — **probe, never hardcode**, for control as much as audio.

**So channel resolution does not use SDP at all.**
[tools/probe-aoc.py](../tools/probe-aoc.py) finds both channels with nothing
but stdlib sockets, using the two facts above: the control channel answers a
GAIA query while the others stay silent, and the audio channel announces
itself by flipping `is_aoc_connected`. That is more dependable than `sdptool`,
needs no D-Bus profile registration, and works identically on both platforms.

## Through Bumble, in an LXC container

BlueZ can't work in a container: the kernel refuses Bluetooth sockets outside
the host's own network namespace. [Bumble](https://github.com/google/bumble)
drives a USB dongle itself, through libusb, so the kernel's Bluetooth is never
involved. [tools/probe-bumble.py](../tools/probe-bumble.py) tried it in an
unprivileged Ubuntu 24.04 container on Proxmox (pve1), with a CSR dongle
passed in as a USB device (docs/proxmox.md), against the UV-Pro. **Everything
worked:**

| step | result |
| --- | --- |
| open the dongle | `0a12:0001`, HCI/LMP 6 (Bluetooth 4.0), address `00:1A:7D:DA:71:13` |
| scan | the radio answered as `UV-PRO` |
| pair, then encrypt | accepted on the first connection; the key in `bumble-keys.json` was reused after that |
| control channel | answered GAIA: 4 on the first connection, 1 on the next |
| audio channel | 2, which flipped `is_aoc_connected`, as on every host so far |
| 45 s capture | 517 kB, 1,658 audio frames, parsed by `sidecar/htframe.py` |

The capture had no `0x01` end marker because the radio was receiving for the
whole 45 seconds (`in_rx` and `squelch` set, RSSI 10 to 11 on every poll),
not because markers are missing.

What it took, beyond Bumble itself (`pip install bumble` in a venv):

- **On the host, `btusb` must let go of the dongle.** A container can't take it
  from the host's driver. Blacklisting `btusb` does that, and also turns off
  any other Bluetooth adapter on the host.
- **`libatomic1`.** Bumble uses its own copy of libusb, which needs it, and
  the template's minimal Ubuntu doesn't have it.
- **The rules above hold.** A `--control 4` run straight after `--discover`
  was refused, and the next full discovery found control on 1. Probe, hold,
  and power-cycle the radio when it refuses.

`00:1A:7D:DA:71:13` is the address most CSR clones share. One per radio is
fine; two near the same radio would look like the same device.

Bumble also supports the TP-Link UB500 (Realtek RTL8761B), which needs its
firmware loaded each time it starts (`bumble-rtk-fw-download`). Not tried yet.

### The `bumble` backend

[`sidecar/bumble_link.py`](../sidecar/bumble_link.py) is the sidecar's
`bumble` backend. Everything above Bluetooth is `bluez.RadioLink`, unchanged,
so every rule in [the backend](#the-backend) table holds for it too. Only the
channels underneath differ: Bumble runs on its own event loop in one thread,
and each RFCOMM channel reaches RadioLink as an object with the few socket
methods it uses.

What it adds:

- **Pairing keys** are Bumble's own, in `<dataDir>/bumble-keys.json`. A bond
  made by BlueZ or Windows doesn't carry over, so the first connection pairs:
  put the radio in pairing mode for it. The probe's `bumble-keys.json` can be
  copied there instead, for the same dongle.
  A key the radio refuses (it paired with something else since, or forgot us)
  is dropped, and the same link pairs afresh; if the radio has hung up by then,
  the card says to put it in pairing mode and connect again.
- **An unencrypted link is used, with a warning.** The UV-Pro accepted
  encryption, but it isn't known to require it.
- **The dongle takes no incoming connections.** Radios are dialled; nothing
  answers a stranger.
- **Scanning is a Bluetooth inquiry**, 8 seconds, listing everything that
  answers. BlueZ's scan listed only paired devices.
- **A dongle missing at the start is tried again.** Unplugged, or not passed
  in yet, it leaves the backend answering every command with why it couldn't
  open it; a radio's retry tries the dongle again, at most every 30 seconds, and
  uses it once it opens. The log then says "the Bluetooth backend started on a
  retry". No restart is needed after plugging it back in.

**A gap in Bumble 0.0.236 worked around:** when the far end closes an RFCOMM
channel, Bumble answers but never marks the channel closed or says so. The
backend hooks that answer so a reader isn't left waiting on a dead channel.
CI pins that version for this reason.

Tested against a fake radio on Bumble's virtual controller
(`sidecar/test_bumble_link.py`): finding the channels past a silent one,
holding control open, a transmission arriving as one run and decoding, a
radio closing a channel, dropping and being reconnected, and a clean
disconnect. The virtual controller can't encrypt, so encryption is only
proven by the probe on the real radio.

**Then against the real UV-Pro, in LXC 113 on pve1** (unprivileged, the CSR
dongle passed in with the `airscribe` group, Bumble 0.0.236 in a venv, the
probe's pairing key copied to `/var/lib/airscribe/bumble-keys.json`): it
connected, and the page showed the radio receiving with its RSSI, battery
(99%) and channel name (W1BIM, 146.970 MHz) read from the radio's own table,
and recorded its transmissions as clips (1.1 s and 22 s). Everything above
Bluetooth behaved as it does over BlueZ.

**One dongle, two radios:** a second UV-Pro (`38:D2:00:01:56:21`) was then
added and connected through the same CSR dongle while the first stayed
connected, each with its own link, channels, battery and channel name, and
transmissions kept arriving and being transcribed. Two radios that scan the
same channels would each record the same transmission, as separate clips.

## The UV-Pro

This project is developed against a **BTech UV-Pro**, the radio BenLink was
originally written for and the best-tested model upstream, so it is the one to
trust when the reference code branches per model. Nothing below is UV-Pro
specific — the service UUIDs and framing are shared across the supported
radios — but the UV-Pro is what any of it has actually been checked against.

First steps on the Ubuntu host, before any of this code can work:

```sh
bluetoothctl                     # scan on / pair / trust — two devices, in quick succession
bluetoothctl info <MAC> | grep -i uuid
```

The `info` output should list `39144315-32fa-40db-85ed-fbfeba2d86e6` (see
above — confirmed present on real hardware). That is what `scan` keys on, and
seeing it confirms the pairing the audio channel depends on. `sdptool browse
<MAC>` then shows the RFCOMM channel numbers the next step has to resolve
programmatically. The radio may present more than one bond; pair whatever
`scan on` actually shows rather than deriving an address.

## First contact with hardware

The backend's first run against a real UV-Pro, on Ubuntu 24.04, worked. With
the squelch opened by hand it produced 36 `audio` events carrying 3.52 s of
decoded PCM, an `audio-end`, and a clean `disconnected` on exit.

What the audio shows:

- **ffmpeg decoded the SBC.** The samples are smooth and continuous, swing to
  full scale, and about 9% clip — loud, unmuted receiver noise. A wrong decode
  produces discontinuous rubbish, not a coherent waveform.
- **It is band-limited, not white.** Zero crossings came to 0.062 per sample.
  White noise at 32 kHz would be near 0.5; noise through this radio's
  300–3000 Hz voice path should be 0.06–0.14, and it is. (An earlier reading
  of this as "not hiss" applied the white-noise figure and was wrong.)
- **Chunking is right.** 6400-byte chunks are exactly 100 ms at 32 kHz.

### The status bits do not mean "audio is flowing"

Worth its own heading, because it decides the segmentation design.

Throughout those 3.52 seconds of audio, every `radio-status` poll reported
`in_rx=False`, `squelch=False`, `rssi=0`. Opening the squelch by hand unmutes
the receiver without there being a signal, so the radio streams audio while
reporting that it is receiving nothing.

**`is_in_rx` and `is_sq` track a signal being present, not audio being sent.**
Anything that segmented on them alone would have missed this transmission
entirely. The run markers are the boundary to trust, and the status bits are
the fallback — which is the way round `src/segmenter.js` already has it.

## The backend

[`sidecar/bluez.py`](../sidecar/bluez.py) implements the above. It is written
but has **not yet been run against a radio**, so treat the first connection as
a test rather than a formality.

Each rule it follows came from something observed here:

| It does | Because |
| --- | --- |
| holds both channels for the life of the connection | reopening the control channel is refused, and repeating that wedges the radio |
| ignores a failed `bluetoothctl connect` | it reports `br-connection-profile-unavailable` while the link comes up regardless |
| probes for channels, and skips probing when told them | channel numbers differ per radio and are not stable, but each probe costs a session |
| decodes SBC once per transmission | the radio delimits transmissions, so a run can be decoded whole, with no long-lived decoder |
| treats one missed status poll as normal, three as a lost link | polls do miss while audio is flowing |

Audio is decoded with ffmpeg, which must be built with the SBC decoder;
[`sidecar/sbc.py`](../sidecar/sbc.py) checks for it at startup rather than
letting the first transmission fail.

## Superseded

`BluezBackend.connect()` previously raised "not implemented". What remained
then, and how it was resolved:

1. ~~SDP lookup of the two channel numbers.~~ Replaced by probing; SDP does
   not work reliably against these radios.
2. Open both sockets, run `FrameReader`, decode SBC to PCM (`libsbc1` through
   `ctypes` is the likely route; upstream has a pure-Dart SBC decoder in
   `src/lib/sbc/` to check against).
3. Read enough GAIA status to report connection state and RSSI.

None of this can be validated without a radio, which is why the simulator was
built first: it exercises everything downstream of these items.

## Sidecar protocol

Requests `{"id", "cmd": "scan"|"connect"|"disconnect"|"ping", "mac"?}`; replies
`{"id", "ok", "result"|"error"}`. `scan` returns `{mac, name, radio}` rows.
Events:

- `{"event":"status","mac","state":"connected"|"disconnected","rssi"?}`
- `{"event":"audio-start","mac","transmit":bool}` — the radio opened a run
- `{"event":"audio","mac","rx":bool,"transmit":bool,"pcm":"<base64 s16le 32 kHz mono>"}`
- `{"event":"audio-end","mac"}` — the radio closed the run

Audio arrives as ~100 ms chunks. A backend that cannot produce the run markers
may send `audio` alone; segmentation then falls back to squelch and energy, and
is correspondingly worse at telling two quick transmissions apart.
