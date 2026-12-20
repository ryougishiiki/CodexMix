#include "Engine.h"
#include <juce_audio_formats/juce_audio_formats.h>
#include <process.h>
#include <cmath>

using namespace juce;
namespace
{
var object() { return var (new DynamicObject()); }
var failure (const String& reason)
{
    auto result = object();
    result.getDynamicObject()->setProperty ("error", reason);
    return result;
}
const File base = File::getSpecialLocation (File::windowsLocalAppData).getChildFile ("CodexMix");

struct NativeWindow final : DocumentWindow
{
    NativeWindow (AudioPluginInstance& plug, AudioProcessorEditor* editor)
        : DocumentWindow (plug.getName() + "  |  Codex Mix Rack", Colour (0xff181a1d),
                          DocumentWindow::closeButton, true)
    {
        setUsingNativeTitleBar (true);
        setResizable (false, false);
        setContentOwned (editor, true);
        centreWithSize (getWidth(), getHeight());
        setVisible (true);
    }
    void closeButtonPressed() override { setVisible (false); }
};

// A bounded tap at the rack output. No allocation, disk I/O or blocking on the audio thread.
struct Capture
{
    AudioBuffer<float> buffer;
    int frames = 0, cursor = 0;
    double rate = 0;
    String file, error;
    float peak = 0;
    SpinLock lock;
    bool waitForPlayback = true;
    void push (const AudioBuffer<float>& src, double currentRate, AudioPlayHead* playhead)
    {
        const SpinLock::ScopedTryLockType guard (lock);
        if (! guard.isLocked() || cursor >= frames) return;
        if (waitForPlayback && cursor == 0)
        {
            if (!playhead) return;
            const auto pos = playhead->getPosition();
            if (!pos || !pos->getIsPlaying()) return;
        }
        if (currentRate != rate || buffer.getNumChannels() != src.getNumChannels())
        {
            cursor = -1;
            return;
        }
        if (cursor < 0) return;
        const auto n = jmin (frames - cursor, src.getNumSamples());
        for (int c = 0; c < src.getNumChannels(); ++c) buffer.copyFrom (c, cursor, src, c, 0, n);
        cursor += n;
    }
    void flush()
    {
        if (file.isNotEmpty() || error.isNotEmpty()) return;
        {
            const SpinLock::ScopedLockType guard (lock);
            if (cursor < 0) { error = "Audio format changed during capture"; return; }
            if (frames == 0 || cursor != frames) return;
        }
        auto folder = base.getChildFile ("Captures");
        folder.createDirectory();
        const auto out = folder.getChildFile (Uuid().toString() + ".wav");
        std::unique_ptr<OutputStream> stream = out.createOutputStream();
        if (! stream) { error = "Unable to create capture"; return; }
        auto writer = WavAudioFormat{}.createWriterFor (stream, AudioFormatWriterOptions{}
                      .withSampleRate (rate).withNumChannels (buffer.getNumChannels()).withBitsPerSample (32));
        if (! writer || ! writer->writeFromAudioSampleBuffer (buffer, 0, frames))
        {
            error = "Unable to write capture";
            return;
        }
        writer.reset();
        peak = buffer.getMagnitude (0, frames);
        file = out.getFullPathName();
        const SpinLock::ScopedLockType guard (lock);
        buffer.setSize (0, 0);
    }
    var status()
    {
        flush();
        if (error.isNotEmpty()) return failure (error);
        auto answer = object();
        auto* o = answer.getDynamicObject();
        o->setProperty ("state", frames == 0 ? "idle" : file.isNotEmpty() ? "complete" : "capturing");
        o->setProperty ("sampleRate", rate);
        o->setProperty ("frames", frames);
        { const SpinLock::ScopedLockType guard (lock); o->setProperty ("captured", cursor); }
        if (file.isNotEmpty())
        {
            o->setProperty ("file", file);
            o->setProperty ("peakDb", Decibels::gainToDecibels (peak, -160.f));
        }
        return answer;
    }
    var start (double seconds, double sampleRate, int channels, bool wait)
    {
        if (! std::isfinite (seconds) || seconds < 0.1 || seconds > 30 || sampleRate < 8000 ||
            sampleRate > 384000 || channels < 1 || channels > 2) return failure ("Capture needs a prepared mono or stereo instance and 0.1 to 30 seconds");
        int n = roundToInt (sampleRate * seconds);
        AudioBuffer<float> next (channels, n);
        {
            const SpinLock::ScopedLockType guard (lock);
            buffer = std::move (next);
            frames = n; cursor = 0; rate = sampleRate; waitForPlayback = wait;
            file.clear(); error.clear();
        }
        return status();
    }
};

class Rack final : public AudioProcessor, private Timer
{
public:
    Rack() : AudioProcessor (BusesProperties().withInput ("Input", AudioChannelSet::stereo(), true)
                                            .withInput ("Sidechain", AudioChannelSet::stereo(), false)
                                            .withOutput ("Output", AudioChannelSet::stereo(), true))
    {
        directory.createDirectory();
        startTimer (100);
    }
    ~Rack() override
    {
        stopTimer();
        window.reset();
        directory.getChildFile ("status.json").deleteFile();
        directory.deleteFile();
    }
    bool isBusesLayoutSupported (const BusesLayout& b) const override
    {
        const auto c = b.getMainOutputChannelSet();
        return (c == AudioChannelSet::mono() || c == AudioChannelSet::stereo()) && b.getMainInputChannelSet() == c
               && (b.inputBuses.size() == 1 || b.inputBuses[1].size() <= 2);
    }
    void prepareToPlay (double sr, int size) override
    {
        rate = sr;
        engine.prepare (sr, size, getMainBusNumOutputChannels(), getTotalNumInputChannels() - getMainBusNumInputChannels());
        refreshLatency();
    }
    void releaseResources() override { engine.release(); }
    void processBlock (AudioBuffer<float>& b, MidiBuffer& m) override
    {
        ScopedNoDenormals guard;
        engine.process (b, m, getPlayHead());
        auto main = getBusBuffer (b, false, 0);
        tap.push (main, rate.load(), getPlayHead());
        peak.store (main.getMagnitude (0, main.getNumSamples()));
        samples.fetch_add (b.getNumSamples(), std::memory_order_relaxed);
    }
    void refreshLatency()
    {
        const auto current = engine.latency();
        if (getLatencySamples() != current) setLatencySamples (current);
    }
    void updateTrackProperties (const TrackProperties& t) override
    {
        const ScopedLock guard (stateLock);
        track = t.name.value_or (String());
    }
    const String getName() const override { return "Codex Mix Rack"; }
    bool acceptsMidi() const override { return false; }
    bool producesMidi() const override { return false; }
    double getTailLengthSeconds() const override { return tail.load(); }
    int getNumPrograms() override { return 1; }
    int getCurrentProgram() override { return 0; }
    void setCurrentProgram (int) override {}
    const String getProgramName (int) override { return {}; }
    void changeProgramName (int, const String&) override {}
    bool hasEditor() const override { return true; }
    AudioProcessorEditor* createEditor() override;
    String title() { const ScopedLock guard (stateLock); return engine.name(); }
    String info()
    {
        const ScopedLock guard (stateLock);
        return (label.isNotEmpty() ? label : track) + "   /   " + id.substring (0, 10);
    }
    void getStateInformation (MemoryBlock& output) override
    {
        if (! MessageManager::getInstance()->isThisTheMessageThread())
        {
            MessageManager::callSync ([&] { getStateInformation (output); });
            return;
        }
        const ScopedLock guard (stateLock);
        if (! pending.isEmpty()) { output = pending; return; }
        if (! unresolved.isEmpty()) { output = unresolved; return; }
        MemoryBlock child;
        engine.save (child);
        MemoryOutputStream os (output, false);
        os.writeInt (0x43524b31);
        os.writeString (label);
        os.writeInt ((int) child.getSize());
        os.write (child.getData(), child.getSize());
    }
    void setStateInformation (const void* data, int size) override
    {
        if (! data || size < 9 || size > 128 * 1024 * 1024) return;
        const ScopedLock guard (stateLock);
        pending = MemoryBlock (data, (size_t) size);
        if (MessageManager::getInstance()->isThisTheMessageThread()) restorePending();
    }
    bool restorePending()
    {
        if (pending.isEmpty()) return true;
        MemoryInputStream is (pending, false);
        if (is.readInt() != 0x43524b31) { pending.reset(); loadError = "Invalid rack header"; return false; }
        String next = is.readString();
        const auto length = is.readInt();
        if (length < 0 || length != is.getNumBytesRemaining())
        {
            pending.reset(); loadError = "Invalid child state length"; return false;
        }
        window.reset();
        if (! engine.restore ((const char*)pending.getData() + is.getPosition(), length))
        {
            loadError = "Cannot restore plug-in state. Check plug-in path and activation.";
            unresolved = std::move (pending);
            return false;
        }
        pending.reset(); unresolved.reset(); loadError.clear();
        label = next;
        refreshLatency();
        return true;
    }
    var showChild (bool open)
    {
        const ScopedLock guard (stateLock);
        if (open)
        {
            if (auto* p = engine.plugin())
            {
                if (! window)
                {
                    auto* ed = p->createEditorIfNeeded();
                    if (! ed) return failure ("Plug-in has no native editor");
                    window = std::make_unique<NativeWindow> (*p, ed);
                }
                window->setVisible (true); window->toFront (true);
            }
            else return failure ("Load a plug-in first");
        }
        else window.reset();
        auto r = object(); r.getDynamicObject()->setProperty ("open", open); return r;
    }
    std::atomic<float> peak {0};
private:
    const String id = Uuid().toString();
    const File directory = base.getChildFile ("Instances").getChildFile (id);
    CriticalSection stateLock;
    Engine engine;
    Capture tap;
    std::unique_ptr<NativeWindow> window;
    String label, track, loadError;
    MemoryBlock pending, unresolved;
    std::atomic<double> rate {0}, tail {0};
    std::atomic<int64> samples {0};
    int64 lastBeat = 0;
    bool busy = false;
    void notify()
    {
        refreshLatency();
        updateHostDisplay (ChangeDetails{}.withNonParameterStateChanged (true));
    }
    var summary()
    {
        auto r = object();
        auto* o = r.getDynamicObject();
        o->setProperty ("id", id);
        o->setProperty ("label", label);
        o->setProperty ("track", track);
        o->setProperty ("name", engine.name());
        o->setProperty ("pid", _getpid());
        o->setProperty ("timeMs", Time::currentTimeMillis());
        o->setProperty ("sampleRate", rate.load());
        o->setProperty ("latency", getLatencySamples());
        o->setProperty ("processedSamples", samples.load());
        o->setProperty ("lastPeakDb", Decibels::gainToDecibels (peak.load(), -160.f));
        if (loadError.isNotEmpty()) o->setProperty ("restoreError", loadError);
        return r;
    }
    var snapshot (const var& req)
    {
        const auto dir = base.getChildFile ("Snapshots");
        const auto act = req["action"].toString();
        dir.createDirectory();
        if (act == "list")
        {
            Array<var> names;
            for (const auto& f : dir.findChildFiles (File::findFiles, false, "*.cmrack")) names.add (f.getFileNameWithoutExtension());
            auto r = object(); r.getDynamicObject()->setProperty ("names", names); return r;
        }
        const auto name = req["name"].toString();
        if (name.isEmpty() || name.length() > 100 || name != File::createLegalFileName (name)
            || name == "." || name.contains ("..") || name.containsAnyOf ("/\\:"))
            return failure ("Invalid snapshot name");
        const auto f = dir.getChildFile (name + ".cmrack");
        MemoryBlock state;
        if (act == "save")
        {
            getStateInformation (state);
            if (state.isEmpty() || ! f.replaceWithData (state.getData(), state.getSize())) return failure ("Snapshot could not be written");
        }
        else if (act == "restore")
        {
            if (f.getSize() < 9 || f.getSize() > 128 * 1024 * 1024 || ! f.loadFileAsData (state)) return failure ("Snapshot unavailable");
            auto oldLabel = label;
            pending = state;
            if (! restorePending()) return failure (loadError);
            label = oldLabel;
            notify();
        }
        else return failure ("Unknown snapshot action");
        auto r = summary(); r.getDynamicObject()->setProperty ("snapshot", name); return r;
    }
    var dispatch (const var& req)
    {
        const auto op = req["op"].toString();
        if (op == "label") { label = req["label"].toString().substring (0, 100); notify(); return summary(); }
        if (op == "snapshot") return snapshot (req);
        if (op == "editor") return showChild ((bool)req["open"]);
        if (op == "measure") return tap.start ((double)req["seconds"], rate.load(), getTotalNumOutputChannels(),
                                               !req.hasProperty("waitForPlay") || (bool)req["waitForPlay"]);
        if (op == "measure_result") return tap.status();
        if (op == "load") window.reset();
        auto result = engine.handle (req);
        if (op == "load" && !result.hasProperty ("error")) { loadError.clear(); unresolved.reset(); }
        if (op == "set" || op == "load") notify();
        if (op == "status" && result.isObject())
        {
            auto meta = summary();
            for (const auto& p : meta.getDynamicObject()->getProperties()) result.getDynamicObject()->setProperty (p.name, p.value);
        }
        return result;
    }
    void timerCallback() override
    {
        if (busy) return;
        const ScopedValueSetter<bool> inside (busy, true);
        const ScopedLock guard (stateLock);
        restorePending();
        tap.flush();
        if (const auto* p = engine.plugin()) tail = p->getTailLengthSeconds();
        refreshLatency();
        auto requests = directory.findChildFiles (File::findFiles, false, "*.req.json");
        for (auto f : requests)
        {
            auto token = f.getFileName().dropLastCharacters (9);
            if (!token.containsOnly ("0123456789abcdefABCDEF-") || token.length() < 16 || token.length() > 64 || f.getSize() > 1024*1024) continue;
            auto work = directory.getChildFile (token + ".inprogress");
            if (!f.moveFileTo (work)) continue;
            var result;
            try { result = dispatch (JSON::parse (work.loadFileAsString())); }
            catch (...) { result = failure ("Exception during plug-in operation. Verify state."); }
            directory.getChildFile (token + ".res.json").replaceWithText (JSON::toString (result, true, 12));
            work.deleteFile();
            lastBeat = 0;
            break;
        }
        auto now = Time::currentTimeMillis();
        if (now - lastBeat >= 950)
        {
            directory.getChildFile ("status.json").replaceWithText (JSON::toString (summary(), true, 10));
            lastBeat = now;
        }
    }
};

struct Panel final : AudioProcessorEditor, private Timer
{
    Rack& owner;
    TextButton edit { "Open plug-in" };
    TextButton hide { "Close" };
    Label title, detail;
    explicit Panel (Rack& p) : AudioProcessorEditor (p), owner (p)
    {
        setSize (444, 170);
        addAndMakeVisible (edit); addAndMakeVisible (hide);
        addAndMakeVisible (title); addAndMakeVisible (detail);
        title.setFont (Font (FontOptions (23.f, Font::bold)));
        detail.setColour (Label::textColourId, Colour (0xffa7b5bb));
        edit.setColour (TextButton::buttonColourId, Colour (0xff8ce1c2));
        edit.setColour (TextButton::textColourOffId, Colour (0xff0e2725));
        edit.onClick = [this] { owner.showChild (true); };
        hide.onClick = [this] { owner.showChild (false); };
        title.setBounds (16, 36, 405, 34); detail.setBounds (16, 69, 405, 23);
        edit.setBounds (20, 110, 146, 35); hide.setBounds (172, 110, 78, 35);
        timerCallback(); startTimerHz (10);
    }
    void timerCallback() override
    {
        auto s = owner.title();
        title.setText (s.isEmpty() ? "Ready to load an effect" : s, dontSendNotification);
        detail.setText (owner.info(), dontSendNotification);
        repaint();
    }
    void paint (Graphics& g) override
    {
        g.fillAll (Colour (0xff171c20)); g.setColour (Colour (0xff8ce1c2));
        g.setFont (Font (FontOptions (12.f, Font::bold)));
        g.drawText ("CODEX   /   MIX RACK", 21, 12, 277, 20, Justification::centredLeft);
        float v = jlimit (0.f, 1.f, (Decibels::gainToDecibels (owner.peak.load()) + 60.f) / 60.f);
        g.setColour (Colour (0xff343f46)); g.fillRect (272, 125, 150, 5);
        g.setColour (Colour (0xff8ce1c2)); g.fillRect (272, 125, roundToInt (150*v), 5);
    }
};
AudioProcessorEditor* Rack::createEditor() { return new Panel (*this); }
}

AudioProcessor* JUCE_CALLTYPE createPluginFilter() { return new Rack(); }
