# CodexMix

CodexMix connects Codex to Fender Studio Pro 8 on Windows x64. The `fender_studio` MCP server operates the DAW. The `mix_rack` MCP server controls third-party VST3 effects loaded inside **Codex Mix Rack**. Each rack is a VST3 insert that hosts one effect. Chain several inserts to build a signal path.

| Directory | Contents |
| --- | --- |
| [source/rack](source/rack) | C++20 host, JUCE controller patch, RackProbe and RackSweep |
| [rack-mcp](rack-mcp) | Stdio server, local command-line client and protocol tests |
| [studio](studio) | Studio Pro bridge, edit tasks, audio analyzer, client and tests |
| [validation](validation) | Synthetic DAWproject generator and [parameter coverage](validation/Parameter-coverage.csv) |

See the [operating guide and validation results](GUIDE.md) for signal flow, control workflows and measured results on Studio Pro 8.0.3. The 18-effect trial covers Audio Hertz and FabFilter. WaveShell class selection needs a separate trial with an installed, activated Waves product. Standard DAW inserts outside the rack retain their existing state. Host parameter access depends on what each VST3 exposes. Some operations require the vendor editor.

## Restore from source

Use a fresh checkout. The reference deployment lives at `D:\A_Mixtool\CodexMix`. Keep your existing installation intact while testing a build. For another location, review `STUDIO_CLIENT` and `PLUGIN_ROOTS` in [server.mjs](rack-mcp/server.mjs), the VST3 directories in [Engine.cpp](source/rack/Engine.cpp), the installation paths in the two [studio](studio) clients and the [Codex template](codex-mix.example.toml). The native host and rack service need matching plug-in roots.

### Build the rack

Run these commands from the repository root in an x64 Visual Studio developer PowerShell with Git, CMake 3.22 or later and Ninja. The patch gives the host access to the VST3 edit controller.

```powershell
git clone --depth 1 --branch 8.0.18-security https://github.com/juce-framework/JUCE.git source/JUCE
if ((git -C source/JUCE rev-parse HEAD) -ne 'e929d107f59a7d14d826236bbe66fcc4ee46fdc8') { throw 'Unexpected JUCE revision' }
git -C source/JUCE apply ../rack/controller.patch
if ($LASTEXITCODE) { throw 'JUCE patch failed' }
cmake -S source/rack -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build --target MixRack_VST3 RackProbe RackSweep --parallel 4
```

Close Studio Pro before copying the complete `build/MixRack_artefacts/Release/VST3/Codex Mix Rack.vst3` directory into `%LOCALAPPDATA%\Programs\Common\VST3`. Keep a single installed copy. RackProbe and RackSweep are optional standalone diagnostics that load locally installed third-party code.

### Install dependencies and run offline tests

The reference environment uses Node.js 24 and Python 3.12. Use a Python 3.12 executable for the first command.

```powershell
python -m venv studio/audio/.venv
& ./studio/audio/.venv/Scripts/python.exe -m pip install -r studio/audio/requirements.installed-win312.txt
npm.cmd --prefix studio ci
npm.cmd --prefix rack-mcp ci
npm.cmd --prefix studio test
npm.cmd --prefix rack-mcp test
& ./studio/audio/.venv/Scripts/python.exe validation/make-check.py
```

The generator writes a 16-second, two-track project to `validation/generated/CodexMix-Check.dawproject`. Import it into a new song and apply the chain in the [guide](GUIDE.md#signal-path-and-results) to repeat the live trial. The processed Studio Pro song and rendered audio referenced in the guide belong to a separate local archive. The live suite in `studio/test/live` can change the active song. Use a disposable session.

### Connect Studio Pro and Codex

On a new workstation, launch Studio Pro once to create its profile, then close it. Confirm the profile and app paths before installing the device.

```powershell
$env:STUDIO_ONE_MCP_HOME = Join-Path $PWD 'studio/runtime'
$env:STUDIO_ONE_APP = 'D:/A_Mixtool/Studio Pro 8'
node studio/scripts/install-device.js --profile "$env:APPDATA\Fender\Studio Pro 8"
node studio/index-factory-aliases.mjs
```

1. Start Studio Pro and add **studio-one-mcp → MCP Bridge** under **Options → External Devices** if missing. The Windows bridge uses the DAW timer. Leave script evaluation disabled.
2. Replace `WINDOWS_USER` in [codex-mix.example.toml](codex-mix.example.toml), check every directory and ensure Node is on the client's PATH. Merge only the two server sections into your Codex configuration. Keep the device and the server on the same `STUDIO_ONE_MCP_HOME`.
3. Open a new Codex session and the test song. Check `live_status`, `live_song` and `rack_instances` before making changes. Use `rack_plugins` to locate an installed effect and `rack_insert` to insert it on a uniquely named channel.

## Provenance

The Studio Pro integration derives from [b4blue/fender-studio-mcp at 35c1feed](https://github.com/b4blue/fender-studio-mcp/tree/35c1feed8d973f459f6f0e3f4da7f4f6ed629794) under its [MIT license](studio/LICENSE). The local changes adapt device polling and main-output handling, and add command-line helpers. The native build uses JUCE under the AGPLv3 option. See the [JUCE](source/rack/JUCE-LICENSE.md) and [VST3 SDK](source/rack/VST3-SDK-LICENSE.txt) notices.

This repository excludes installed effects, plug-in licenses and activation data, workstation configuration, device registrations, runtime mailboxes, snapshots, songs, captures and build products.
