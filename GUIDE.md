# CodexMix validation and operating guide

Windows x64 · Fender Studio Pro 8.0.3.111164 · 20 December 2026

## Outcome

Codex controls the DAW through **fender_studio** and hosted effects through **mix_rack**. Both servers were launched over stdio using the workstation's actual Codex configuration. Studio Pro recognized Codex Mix Rack as a VST3 effect. The test involved only the new CodexMix-Check song and generated signals.

- 18 locally installed effects loaded inside the running DAW. Each passed a write, a separate parameter query and restoration. The table records the live test per effect.
- A separate native test exercised 3,895 of 5,694 parameter entries in isolated processes using the same host engine. All 3,895 returned the requested value within 0.00001 normalized units and returned to baseline. No drift appeared in the final scan. In 57 cases the displayed text stayed the same at the two settings. This test measures controller state and does not establish an audible effect from every control.
- The offline test excluded 1,707 MIDI controls, 41 display or preference settings, 36 undocumented internal entries, three command or interface entries and 12 read-only or hidden entries. The tool can address writable items outside this test set. A parameter can also depend on another control or on the signal.
- A separate 997 Hz processing test passed for each effect, including a new instance restored from saved state. FAN did not accept the selected display string. Its normalized value worked. Use normalized input when a plug-in rejects text, then inspect the displayed result.
- The DAW bridge advertises 63 tools. Evaluation of arbitrary scripts is disabled both in the device and in Codex. The rack server exposes 13 tools. Ten rack server tests passed. The earlier upstream offline suite passed 217 tests and skipped one Mac-only test. The modified track-edit code passed 13 targeted tests.

## Signal path and results

| Stage | Effect | Verified settings |
|---|---|---|
| Keys | Pro-Q 4 | Band 1 active, 320 Hz, −3 dB, Q 1.250, dynamic range −1.5 dB |
| Pulse | Pro-C 3 | Auto Gain off, −28 dB threshold, 2:1, 15 ms attack, 110 ms release |
| BUS 1 | Pro-L 2 | Gain +2 dB, ceiling −1 dBTP |
| Main output | Pro-Q 4 | Flat monitoring instance at unity for controlled output measurements |

Both tracks feed BUS 1. The original three effects retained all 12 selected values across a complete Studio Pro restart. A desktop drag on the Pro-Q 4 graph changed the gain to −1.35 dB. The controller read the same value. The MCP restored −3 dB and the original editor displayed that value. An additional rack was inserted on the main output by the combined rack_insert tool. The final save contains four rack states. All 14 selected fields were checked in the running project.

The main rack captured the test song at 44.1 kHz without a system loopback. A second capture used a −6 dB output change. The measured difference was −6.0000 dB with zero relative sample offset. Output was restored to unity. The Studio Pro Export Mixdown dialog rendered the full eight bars with master processing active. After accounting for 2,875 samples of latency in the live tap, the correlation with the offline export was 0.999982 and residual RMS was −75.8 dBFS. The exported WAV is 16 seconds, 44.1 kHz, stereo, 16-bit PCM, −29.41 LUFS integrated and −14.86 dBTP, with zero clipped samples. The conservative level was chosen for testing.

## Coverage by effect

The two rightmost columns describe a single reversible live test inside Studio Pro. The other counts come from the isolated sweep. In the attached CSV, index is the current host index and id is the plug-in parameter ID. They can differ.

| Vendor | Effect | Entries | Verified offline | Live parameter | Before → test → restored |
|---|---|---:|---:|---|---|
| Audio Hertz | AC-1 | 8 | 8 | Output Gain | 0.00 → -1.44 → 0.00 |
| Audio Hertz | AMpre | 9 | 8 | Input | 0.50 → 0.42 → 0.50 |
| Audio Hertz | Echo Clock | 22 | 22 | Output Gain | 0dB → -3dB → 0dB |
| Audio Hertz | FAN | 10 | 10 | Mix | 100% → 92% → 100% |
| Audio Hertz | Portapre | 7 | 7 | Output | 0.53 → 0.45 → 0.53 |
| Audio Hertz | VHS | 38 | 37 | Output | 0.50 → 0.42 → 0.50 |
| FabFilter | Micro | 146 | 9 | Output Gain | 0.00 dB → -5.76 dB → 0.00 dB |
| FabFilter | Pro-C 3 | 237 | 95 | Output Level | 0.00 dB → -5.76 dB → 0.00 dB |
| FabFilter | Pro-DS | 157 | 20 | Output Level | 0.00 dB → -5.76 dB → 0.00 dB |
| FabFilter | Pro-G | 172 | 34 | Output Level | 0.00 dB → -5.76 dB → 0.00 dB |
| FabFilter | Pro-L 2 | 169 | 20 | Output Level | 0.00 dBTP → -2.40 dBTP → 0.00 dBTP |
| FabFilter | Pro-MB | 288 | 144 | Output Level | 0.00 dB → -5.76 dB → 0.00 dB |
| FabFilter | Pro-Q 4 | 737 | 588 | Output Level | 0.00 dB → -5.76 dB → 0.00 dB |
| FabFilter | Pro-R 2 | 273 | 133 | Output Level | 0.00 dB → -5.76 dB → 0.00 dB |
| FabFilter | Saturn 2 | 1088 | 914 | Output Gain | -1.00 dB → -6.76 dB → -1.00 dB |
| FabFilter | Simplon | 156 | 18 | Output Level | 0.00 dB → -3.20 dB → 0.00 dB |
| FabFilter | Timeless 3 | 1144 | 969 | Output Level | 0.00 dB → -5.76 dB → 0.00 dB |
| FabFilter | Volcano 3 | 1033 | 859 | Output Gain | 0.00 dB → -5.76 dB → 0.00 dB |

## Working in a new project

1. Verify the active song with `live_song`. Inspect `live_channels`, `live_inserts` and `rack_instances`. Work on a copy for changes to a production session. A mixer snapshot alone omits plug-in states and some routing.
2. Choose an exact VST3 path from `rack_plugins`. Use `rack_insert` with a unique channel name, path and descriptive label. It adds an instance, checks the difference in the live instance list, loads the effect and labels it. One rack hosts one effect. Add multiple racks in series for a chain. Replacing the child in an existing rack uses `rack_load`.
3. Query `rack_params` by name, index or page. Supply both index and the returned parameter ID in each `rack_set` change. Use display text when supported or a normalized value from zero to one. Read the parameter back separately. Activate the relevant band or mode before evaluating it. A failed batch can contain applied changes. Inspect the receipt and restore the snapshot if needed.
4. Use `rack_editor` for the vendor interface and `rack_snapshot` to store or recall the child state. Verify the editor when a feature is available only through the interface. Save the song. IDs change on reload, so refresh the instance list and verify label, channel context and load status.
5. For measurement, arm `rack_measure` on the intended instance for 0.1–30 seconds, then start playback. Check `rack_measure_result` for the WAV and use `audio_analyze`. The signal is taken immediately after that instance, before downstream inserts and fader changes. Use Studio Pro's full export for the final mix. Inspect the file, range and master FX settings before exporting.

## Boundaries

Existing effects in ordinary Studio Pro slots remain in place. Their controls can be operated in their original windows when accessible. For parameter-level MCP control, start a rack or migrate an effect in a song copy after saving its settings. The bridge does not automatically migrate existing automation or expose each nested parameter as a Studio Pro automation lane. A stereo or mono main bus is supported. The optional sidechain is available when the child and the host agree on the layout. Live external sidechain routing was not tested. Multiple open songs and duplicated rack labels require special care because the host may omit track metadata.

No WaveShell module was installed. The code enumerates the classes available in a VST3 module and supports explicit selection by the returned JUCE class key. Use `rack_classes` on an existing rack to inspect the WaveShell after installation, then load the desired product using its returned classId. Verify its channel configuration, activation, parameter list, sound and save/reopen behavior. Waves compatibility remains unverified. No loadable Valhalla or smart:deess binaries were found. Instruments and VST2 effects are outside this audio-effect host.

## Local installation

- Studio server and diagnostic client — `D:/A_Mixtool/CodexMix/studio`. Upstream [b4blue](https://github.com/b4blue/fender-studio-mcp/tree/35c1feed8d973f459f6f0e3f4da7f4f6ed629794). Local changes include a host-message polling fallback for 8.0.3, support for named main outputs, factory aliases and the actual content roots.
- Rack MCP and diagnostic client — `D:/A_Mixtool/CodexMix/rack-mcp`. Native source — `D:/A_Mixtool/CodexMix/source/rack`. The plug-in is installed under `%LOCALAPPDATA%/Programs/Common/VST3/Codex Mix Rack.vst3`. The service reads VST3 modules from `C:/Program Files/Common Files/VST3` and `D:/A_Mixtool/Plugins`.
- Runtime data — `%LOCALAPPDATA%/CodexMix`. Captures and snapshots stay on this PC. The MCP transports use local stdio and file exchange. The optional native test utilities load third-party code. They are not resident services. No firewall rule was added by this installation.
- Test song — `D:/Documents/Studio Pro/Songs/CodexMix-Check/CodexMix-Check.song`. Four saved rack instances, two source WAVs and the native mixdown are included in the project archive.
- A newly opened Codex session can discover the two MCP registrations. If an existing tool list is stale, use the local clients from PowerShell. The following commands are read-only.

```powershell
node D:/A_Mixtool/CodexMix/studio/cli-call.mjs live_status
node D:/A_Mixtool/CodexMix/studio/cli-call.mjs live_song
node D:/A_Mixtool/CodexMix/rack-mcp/call.mjs rack_instances
node D:/A_Mixtool/CodexMix/rack-mcp/call.mjs rack_plugins '{"query":"WaveShell"}'
```

To disable the integration, set `enabled = false` in each of the two new Codex server sections, then open a fresh session. Studio Pro continues to load saved rack effects independently of Codex. Before removing the rack binary, render or migrate any song that needs it. Remove the MCP Bridge in Studio Pro's External Devices if the DAW service is no longer used. Retain the song and the original media.

## Verified save and stereo export

Use the active file path from `live_song`. Stop the transport and leave Studio Pro idle until the receipt arrives. Restart the MCP client connection to refresh the tool list after updating server code. The local one-shot SDK client also loads the current server immediately.

```powershell
node studio/cli-call.mjs live_save '{"expected_file":"D:/Sessions/Example/Example.song"}'
node studio/cli-call.mjs live_export_mixdown '{"expected_file":"D:/Sessions/Example/Example.song","name":"Example approved"}'
```

- `live_save` waits for the host command, checks the archive and reports a stable file hash. A clean document returns `executed:false` and `state:"unchanged"`. An optional `copy_name` creates an exclusive sibling snapshot that shares the source media. A native `new_version` may require confirmation.
- `live_export_mixdown` targets saved Windows Studio Pro 8 audio sessions with local media, unique names, one stereo output and events spanning zero to End. Automation lanes are supported. Clear solo, record arm, monitoring and write modes. Post-fader effects, instruments, alternative ranges, external hardware and complex output configurations require the regular interactive DAW export. Save explicitly or set `save_first:true` for pending edits.
- The exporter moves the saved main inserts and fader automation to a stereo bus inside a unique temporary document. It verifies routing, insert lists, event selection and length, runs native Mixdown Selection, saves and closes the temporary document, verifies the source and publishes an exclusive WAV in its Mixdown folder. Studio Pro can copy media on save, so leave room for a full media copy and two WAVs. Renders with time-dependent plug-ins can differ between passes. Check the print against the native master when using a new configuration.
- Allow at least 720 seconds for the MCP tool timeout. The client reserves the device mailbox during a save or export. A busy result requires waiting. If a process died, verify the owner PID, current document and pending dialogs before clearing a stale transaction.json. A timed-out operation can still be running. Inspect any retained workspace before repeating a command. Raw Export Mixdown and Update Mastering File commands still open native dialogs.
