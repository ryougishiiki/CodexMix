#include "Engine.h"
#include <iostream>
#include <cmath>
#include <set>
#include <vector>

namespace
{
using namespace juce;
constexpr int rate = 44100, block = 256;

var obj (std::initializer_list<std::pair<Identifier, var>> values)
{
    var r (new DynamicObject());
    for (const auto& [k, v] : values) r.getDynamicObject()->setProperty (k, v);
    return r;
}

struct AudioTrial
{
    double rms = 0, peak = 0;
    bool finite = true;
    std::vector<float> tail;
    explicit AudioTrial (Engine& e)
    {
        AudioBuffer<float> b (2, block);
        MidiBuffer midi;
        constexpr int blocks = 344;
        for (int i = 0; i < blocks; ++i)
        {
            for (int k = 0; k < block; ++k)
            {
                const float sample = (float) (0.1 * std::sin (MathConstants<double>::twoPi * 997.0 * (i * block + k) / rate));
                for (int c = 0; c < 2; ++c) b.setSample (c, k, sample);
            }
            e.process (b, midi, nullptr);
            for (int c = 0; c < 2; ++c)
                for (int k = 0; k < block; ++k)
                {
                    const auto x = b.getSample (c, k);
                    if (! std::isfinite (x)) { finite = false; continue; }
                    peak = jmax (peak, std::abs ((double) x));
                    if (i >= blocks - 128)
                    {
                        tail.push_back (x);
                        rms += x * (double) x;
                    }
                }
        }
        if (! tail.empty()) rms = std::sqrt (rms / tail.size());
    }

    double diff (const AudioTrial& b) const
    {
        if (tail.size() != b.tail.size() || tail.empty()) return -1;
        double acc = 0;
        for (size_t i = 0; i < tail.size(); ++i)
        {
            const double x = (double) tail[i] - b.tail[i];
            acc += x * x;
        }
        return std::sqrt (acc / tail.size());
    }

    bool valid() const { return finite && rms > 1.0e-8; }
    var stats() const { return obj ({{"rms", rms}, {"peak", peak}, {"finite", finite}}); }
};

int priority (const var& p)
{
    auto name = p["name"].toString().toLowerCase().trim();
    if (! (bool) p["writable"] || ! (bool) p["automatable"] || p["value"].isVoid()
        || name.contains ("bypass") || name.contains ("preset") || name.contains ("program")
        || name.contains ("learn") || name.contains ("random") || name.contains ("midi")
        || name.contains ("reset") || name.contains ("solo")) return 100;
    if (name == "output level" || name == "output gain" || name == "output volume") return 0;
    if (name == "output" || name == "input gain" || name == "input level") return 1;
    if (name == "gain" || name == "volume" || name == "trim") return 2;
    if (name == "threshold" || name == "mix" || name == "wet") return 3;
    if (name.contains ("gain") || name.contains ("level")) return 4;
    if ((int) p["steps"] == 0) return 5;
    return 6;
}

var setOne (Engine& engine, const var& row, double value)
{
    Array<var> list;
    list.add (obj ({{"index", row["index"]}, {"id", row["id"]}, {"value", value}}));
    return engine.handle (obj ({{"op", "set"}, {"changes", list}}));
}

var readOne (Engine& engine, const var& row)
{
    const auto r = engine.handle (obj ({{"op", "params"}, {"index", row["index"]}}));
    if (r["params"].size() != 1) return {};
    return r["params"][0];
}

bool matches (const var& row, const var& expected, double value)
{
    return row["id"] == expected["id"] && ! row["value"].isVoid()
           && std::abs ((double) row["value"] - value) <= 1.0e-5;
}

var run (const String& path, const String& key)
{
    Engine one;
    one.prepare (rate, block, 2);
    var result = obj ({{"success", false}, {"rate", rate}, {"block", block}, {"frequencyHz", 997}, {"path", path}});
    auto& out = *result.getDynamicObject();
    auto fail = [&] (String message) { out.setProperty ("error", message); return result; };
    const auto types = one.handle (obj ({{"op", "list_classes"}, {"path", path}}));
    if (types.hasProperty ("error")) return fail (types["error"].toString());
    out.setProperty ("classCount", types["count"]);
    if (key.isEmpty() && (int) types["count"] != 1)
    {
        out.setProperty ("classes", types["classes"]);
        return fail ("Choose a classId as the second argument");
    }
    const auto status = one.handle (obj ({{"op", "load"}, {"path", path}, {"classId", key}}));
    out.setProperty ("load", status);
    if (status.hasProperty ("error")) return fail (status["error"].toString());
    const int count = (int) status["count"];
    std::vector<var> selected;
    std::set<String> ids;
    int writable = 0, automated = 0, read = 0;
    for (int offset = 0; offset < count; offset += 64)
    {
        auto page = one.handle (obj ({{"op", "params"}, {"offset", offset}, {"limit", 64}}));
        const auto* rows = page["params"].getArray();
        if (! rows || (int) page["total"] != count || rows->isEmpty()) return fail ("Parameter page missing");
        for (const auto& p : *rows)
        {
            if ((int) p["index"] != read++) return fail ("Parameter enumeration gap");
            ids.insert (p["id"].toString());
            if ((bool) p["writable"]) ++writable;
            if ((bool) p["automatable"]) ++automated;
            if (priority (p) < 100) selected.push_back (p);
        }
    }
    out.setProperty ("catalogue", obj ({{"rows", read}, {"uniqueIds", (int) ids.size()}, {"writable", writable}, {"automatable", automated}}));
    if (read != count || (int) ids.size() != count) return fail ("Incomplete or ambiguous parameter catalogue");
    if (selected.empty()) return fail ("No reversible parameter found");
    std::stable_sort (selected.begin(), selected.end(), [] (const var& a, const var& b) { return priority (a) < priority (b); });
    AudioTrial before (one);
    out.setProperty ("beforeAudio", before.stats());
    auto p = readOne (one, selected.front());
    if (p.isVoid()) return fail ("Selected parameter unavailable");
    const double initial = (double) p["value"];
    const int steps = (int) p["steps"];
    double value = initial > 0.18 ? initial - 0.08 : initial + 0.08;
    if (steps >= 2)
        value = std::clamp (std::round (initial * (steps - 1)) + (initial >= 0.5 ? -1 : 1), 0.0, (double) (steps - 1)) / (steps - 1);
    out.setProperty ("parameter", p);
    Array<var> bad;
    bad.add (obj ({{"index", p["index"]}, {"text", "invalid-unit-xyz"}}));
    const auto refused = one.handle (obj ({{"op", "set"}, {"changes", bad}}));
    const bool rejected = refused.hasProperty ("error") && matches (readOne (one, p), p, initial);
    out.setProperty ("invalidTextRejected", rejected);
    const auto changed = setOne (one, p, value);
    out.setProperty ("write", changed);
    const auto readback = readOne (one, p);
    out.setProperty ("readback", readback);
    AudioTrial after (one);
    out.setProperty ("afterAudio", after.stats());
    out.setProperty ("changeRms", before.diff (after));
    const auto afterPlayback = readOne (one, p);
    out.setProperty ("afterPlayback", afterPlayback);

    MemoryBlock state;
    one.save (state);
    out.setProperty ("stateBytes", (int) state.getSize());
    const auto back = setOne (one, p, initial);
    const bool reverted = ! back.hasProperty ("error") && matches (readOne (one, p), p, initial);
    out.setProperty ("reverted", reverted);
    Engine two;
    two.prepare (rate, block, 2);
    if (! two.restore (state.getData(), (int) state.getSize())) return fail ("State restoration failed");
    const auto restored = readOne (two, p);
    out.setProperty ("restored", restored);
    AudioTrial replay (two);
    out.setProperty ("restoredAudio", replay.stats());
    out.setProperty ("restoredDiffRms", after.diff (replay));
    const bool isolated = matches (readOne (one, p), p, initial);
    const bool roundTrip = matches (restored, p, value) && matches (readOne (two, p), p, value);
    out.setProperty ("instancesIsolated", isolated);
    out.setProperty ("stateRoundTrip", roundTrip);
    const auto displayValue = readback["text"].toString();
    Array<var> valid;
    valid.add (obj ({{"index", p["index"]}, {"text", displayValue}}));
    auto textWrite = one.handle (obj ({{"op", "set"}, {"changes", valid}}));
    out.setProperty ("displayWrite", textWrite);
    if (! textWrite.hasProperty ("error")) setOne (one, p, initial);
    const bool ok = rejected && ! changed.hasProperty ("error") && matches (readback, p, value)
                    && matches (afterPlayback, p, value) && reverted && isolated && roundTrip
                    && before.valid() && after.valid() && replay.valid();
    out.setProperty ("success", ok);
    if (! ok) out.setProperty ("error", "At least one audio, parameter or state check failed");
    return result;
}
}

int wmain (int argc, wchar_t** argv)
{
    juce::ScopedJuceInitialiser_GUI init;
    auto result = argc < 2 ? obj ({{"error", "Usage: Probe.exe plugin.vst3 [classId]"}})
                           : run (juce::String (argv[1]), argc > 2 ? juce::String (argv[2]) : juce::String());
    std::cout << juce::JSON::toString (result, true).toStdString() << std::endl;
    return (bool) result["success"] ? 0 : 1;
}
