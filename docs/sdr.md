# RTL-SDR dongles

An RTL-SDR dongle (a USB TV stick built on Realtek's RTL2832U, which `lsusb` shows as `0bda:2838 Realtek
Semiconductor Corp. RTL2838 DVB-T`, or an RTL-SDR Blog V3 or V4) is a radio AirScribe tunes itself. A dongle has no
channels, squelch or scan of its own, so AirScribe keeps its channel list, takes each channel out of what the dongle
receives, demodulates it, opens and closes its squelch, and scans. What it hears is then transcribed, searched and
mapped as a handheld's is.

One dongle covers about 1.6 MHz at a time. Every channel in that span is heard **at once**, each as its own stream: two
departments talking over each other become two transmissions, each under its own channel. Channels further apart are
scanned, a span at a time.

What works now:
- analog FM (12.5 and 25 kHz channels) and AM (the airband), 24 MHz to 1.766 GHz;
- CTCSS tones: a channel with a receive tone opens only on that tone, as a radio does;
- scanning, with every channel in a span heard together.

Not yet:
- DCS codes aren't checked: a channel with one opens on any carrier.
- Digital and trunked systems (P25 and others) aren't decoded.

## Setting it up

AirScribe runs the dongle through `rtl_tcp`, from the `rtl-sdr` package. The `.deb` recommends it and the Proxmox
template has it; elsewhere, install it:

```sh
apt install rtl-sdr
```

On the machine the dongle is **plugged into**, keep the kernel's TV-tuner driver off it, or it holds the dongle and
`rtl_tcp` can't open it:

```sh
printf 'blacklist dvb_usb_rtl28xxu\nblacklist rtl2832_sdr\n' > /etc/modprobe.d/no-rtl-tv.conf
modprobe -r rtl2832_sdr dvb_usb_rtl28xxu rtl2832
lsmod | grep rtl28      # nothing, once they're out
```

Then **unplug the dongle and plug it back in**: one the TV driver has had can stay half set up, and send the same
block of bytes over and over whatever it's tuned to. Nothing is heard, and squelch 0 gives only noise.

On Proxmox, do it on the **host**: a container can't change the host's drivers.

### In a Proxmox container

On the host, find the dongle with `lsusb`. Then pass it in as the Bluetooth dongle is
([proxmox.md](proxmox.md#radios-over-bluetooth)), with the dongle's ID:

```sh
gid=$(pct exec <id> -- getent group airscribe | cut -d: -f3)
pct set <id> -dev1 /dev/bus/usb/<bus>/<device>,gid=$gid
```

Use the next free `-devN`. The device number changes when the dongle is unplugged. To survive that, use the
`lxc.cgroup2.devices.allow` and `lxc.mount.entry` lines from proxmox.md, with a udev rule for this dongle on the host:

```sh
echo 'SUBSYSTEM=="usb", ATTRS{idVendor}=="0bda", ATTRS{idProduct}=="2838", MODE="0666"' \
  > /etc/udev/rules.d/90-airscribe-sdr.rules
udevadm control --reload && udevadm trigger
```

Then restart the container. To check it can open the dongle, in the container:

```sh
runuser -u airscribe -- rtl_test -t
```

It should name the tuner (`Found Rafael Micro R820T tuner`, for most). `usb_claim_interface error -6` means the
host's TV-tuner driver still has it. `LIBUSB_ERROR_ACCESS` means the device isn't passed in with the airscribe
group's id.

### A dongle on another machine

`rtl_tcp` can run where the dongle is plugged in, and AirScribe reaches it over the network:

```sh
rtl_tcp -a 0.0.0.0 -p 1234
```

On Windows, give the dongle the WinUSB driver with [Zadig](https://zadig.akeo.ie/) first, then run `rtl_tcp.exe` from
the [rtl-sdr release](https://github.com/rtlsdrblog/rtl-sdr-blog/releases). From WSL, attach the dongle with
`usbipd attach --wsl --busid <busid>` and run `rtl_tcp` there.

`rtl_tcp` has no password: anyone who can reach its port can use the dongle. Run it only on a network you trust.

## Adding it

**Radios → Add an SDR** lists the dongles this machine sees. **Add** one, or **rtl_tcp on another machine** for one
elsewhere (`host:port`). Then **Connect**. The card says which tuner it found.

An SDR that was connected is started again when AirScribe starts, and retried if its dongle stops answering.
**Disconnect** stops it until you connect it again.

## Its channels

**Channels** on its card opens the same dialog as a handheld's ([channels.md](channels.md)): add channels by hand, from
**Stations near me** or from Uniden's database, with a receive tone where they have one. Channels with **Scan** ticked
are the ones it listens to. Each name can be up to 24 characters, and nothing is written to transmit.

Each change is backed up first, as a radio's are, so **Backups** can put an earlier list back.

## Its controls

**Controls** on its card:

- **Dongle**: which one, by its number or serial here, or `host:port`. Takes effect on the next Connect.
- **Gain**: *Automatic* is the tuner's own control. A fixed gain, often 30 to 40 dB, keeps the noise floor steady.
  Turn it down if strong nearby stations bleed into other channels.
- **Squelch**: 0 is always open; 3, the default, opens on a fair signal; 9 opens
  only on strong signals. It applies to every channel.
- **Correction (ppm)**: the dongle's crystal error. A cheap dongle can be 50 ppm off, which is 23 kHz at 460 MHz,
  enough to miss a channel entirely. AirScribe measures how far off each transmission it hears is. After three
  transmissions, it offers **Use N ppm**. An RTL-SDR Blog V3 or V4 is usually within 1 or 2 ppm.
- **Other radios**: don't stay on a channel another radio here is hearing; see
  [below](#leaving-channels-to-other-radios). Off by default.
- **Bias tee**: power on the antenna socket, for an amplifier there (V3 and V4 only).

## How it hears

The dongle runs at 2.048 million samples a second. Each channel is mixed down from its place in the span, filtered to
its width (12.5 kHz narrow, 25 kHz wide, about 10 kHz for AM), and brought to 32 kHz, the rate AirScribe's audio is.
FM is demodulated, de-emphasized and filtered below 300 Hz, as a radio does. AM is demodulated and levelled.

The FM squelch measures the noise above the voice, as a radio's does, not the signal's strength. It holds open
through gaps of up to 0.8 seconds, so a transmission isn't split at a pause. A channel with a CTCSS tone keeps
its first words while the tone is checked, about a quarter of a second, and sends them once the tone is confirmed.
A carrier without its tone is someone else's, and isn't heard.

Each channel takes about 5% of one core on a desktop CPU. A span holds 24 channels at most; more are spread over more
spans.

## Scanning

The channels are grouped into as few spans as cover them, each tuned so no channel sits on the dongle's centre or
near its edges. With one span, there's no scanning: every channel is heard all the time.

With more than one, it moves through them in turn. It waits 150 ms after tuning, listens 250 ms, and stays while
any channel there is busy, for at most 3 minutes, so a stuck carrier doesn't stop the scan. The card shows
*scanning* while it's moving between spans.

### Leaving channels to other radios

With **Other radios** ticked in Controls, a busy channel doesn't keep the scan on its span while a handheld or scanner
connected here is hearing the same frequency (within 3 kHz): that radio has it, so the SDR moves on to catch something
else. A handheld counts by the channel it's on; an SDS150 by the frequency it says it's on. Other SDRs don't count.

It's decided channel by channel: a span with another busy channel no one else has is still held for that one. If
the SDR happens to be on the span anyway, it still records the channel, as a second copy of the transmission.

Another radio says it's receiving a moment after it starts (up to about a second for an SDS150), so the SDR may open
on the channel briefly before it leaves.

## Tested

Tested on made-up signals: FM and AM stations in hiss, CTCSS tones, a strong station on the next channel, and a
tuning error. Also tested through a stand-in for `rtl_tcp` that sends those samples, and through the whole path, from
samples to transmissions filed under their channels. Not yet tested on a real dongle.
